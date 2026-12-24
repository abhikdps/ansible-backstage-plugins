import { stat } from 'node:fs/promises';
import {
  coreServices,
  createBackendFeatureLoader,
  createBackendPlugin,
  createServiceFactory,
  createServiceRef,
  type LoggerService,
} from '@backstage/backend-plugin-api';
import { DatabaseManager } from '@backstage/backend-defaults/database';
import { WinstonLogger } from '@backstage/backend-defaults/rootLogger';
import { ConfigReader, type Config } from '@backstage/config';
import {
  ConfigSources,
  type ConfigSource,
  type ConfigSourceData,
} from '@backstage/config-loader';
import {
  checkLocalSettingsDatabase,
  hasCompleteAapConfig,
  SETUP_PLUGIN_ID,
} from '../setup/config';
import { settingsKey } from './crypto';
import { settingsOwners } from './owners';
import { mountAdminSettings } from './adminRouter';
import {
  readRevision,
  readSelection,
  verifyRevision,
  type SettingsDb,
} from './store';

type ConfigOrigin = 'environment' | 'file' | 'database';

type PortalBoot = {
  config: Config;
  revision?: string;
  sources?: Record<string, ConfigOrigin>;
  operatorSources?: ConfigSourceData[];
};

export const portalBootRef = createServiceRef<PortalBoot>({
  id: 'portal.settings.boot',
  scope: 'root',
});

export function portalSettingsEnabled(config: Config) {
  return config.getOptionalBoolean('ansible.portal.settings.enabled') ?? false;
}

export async function withSettingsDatabase<T>(
  config: Config,
  logger: LoggerService,
  operation: (db: SettingsDb) => Promise<T>,
): Promise<T> {
  const path = checkLocalSettingsDatabase(config);
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      throw new Error(
        'The local portal settings database is missing. Provision it for a fresh installation or restore it from backup.',
      );
    }
    throw error;
  });
  if (!info.isFile()) {
    throw new Error(
      'The local portal settings database path must point to a file.',
    );
  }
  const shutdown: Array<() => Promise<void>> = [];
  const lifecycle = {
    addStartupHook() {},
    addBeforeShutdownHook() {},
    addShutdownHook(hook: () => Promise<void>) {
      shutdown.push(hook);
    },
  };
  const db = DatabaseManager.fromConfig(config, {
    rootLifecycle: lifecycle,
  }).forPlugin(SETUP_PLUGIN_ID, { logger, lifecycle });
  let client: SettingsDb | undefined;
  try {
    client = await db.getClient();
    return await operation(client);
  } finally {
    try {
      for (const hook of shutdown.reverse()) {
        await hook();
      }
    } finally {
      await client?.destroy();
    }
  }
}

export async function loadPortalBoot(
  source: ConfigSource,
  logger: LoggerService,
): Promise<PortalBoot> {
  const stream = source.readConfigData();
  const { value } = await stream.next();
  await stream.return();
  const sourcesAtBoot = value?.configs ?? [];
  const config = ConfigReader.fromConfigs(sourcesAtBoot);
  if (!portalSettingsEnabled(config)) {
    return { config };
  }

  const environment =
    config.getOptionalString('auth.environment') ?? 'development';
  return withSettingsDatabase(config, logger, async db => {
    const selected = await readSelection(db);
    if (selected.mode === 'file' && !hasCompleteAapConfig(config)) {
      throw new Error(
        'Restore the complete operator-file AAP baseline before startup.',
      );
    }
    if (selected.mode !== 'revision') {
      return { config };
    }
    const revision = selected.selected_revision;
    if (!revision) {
      throw new Error('Portal settings require a selected revision.');
    }
    const saved = await readRevision(db, revision, settingsKey());
    if (saved.environment !== environment) {
      throw new Error(
        'The selected portal revision belongs to a different OAuth environment.',
      );
    }

    const owners = settingsOwners(sourcesAtBoot, environment);
    const effective = owners.effective(saved.document);
    if (!hasCompleteAapConfig(effective)) {
      throw new Error(
        'The selected portal revision and operator configuration do not supply a complete AAP configuration.',
      );
    }

    const sources: Record<string, ConfigOrigin> = {};
    for (const paths of Object.values(owners.aapPaths)) {
      for (const path of paths) {
        const sourceType = owners.field([path]).source;
        sources[path] = sourceType === 'default' ? 'database' : sourceType;
      }
    }
    return {
      config: effective,
      revision,
      sources,
      operatorSources: sourcesAtBoot,
    };
  });
}

export const portalBootFactory = createServiceFactory({
  service: portalBootRef,
  deps: {},
  async factory() {
    const logger = WinstonLogger.create({
      meta: { service: 'portal-settings-bootstrap' },
    });
    return loadPortalBoot(ConfigSources.default({ watch: false }), logger);
  },
});

export const portalRootConfigFactory = createServiceFactory({
  service: coreServices.rootConfig,
  deps: { boot: portalBootRef },
  factory: ({ boot }) => boot.config,
});

export const verifyPortalSettings = createBackendFeatureLoader({
  deps: { boot: portalBootRef },
  *loader({ boot }) {
    const { revision, sources, operatorSources } = boot;
    if (!revision || !operatorSources) {
      return;
    }
    yield createBackendPlugin({
      pluginId: SETUP_PLUGIN_ID,
      register(env) {
        env.registerInit({
          deps: {
            database: coreServices.database,
            lifecycle: coreServices.rootLifecycle,
            logger: coreServices.logger,
            router: coreServices.httpRouter,
            httpAuth: coreServices.httpAuth,
            permissions: coreServices.permissions,
            registry: coreServices.permissionsRegistry,
          },
          async init({
            database,
            lifecycle,
            logger,
            router,
            httpAuth,
            permissions,
            registry,
          }) {
            const db = await database.getClient();
            if (boot.config.getOptionalBoolean('permission.enabled')) {
              mountAdminSettings({
                db,
                router,
                httpAuth,
                permissions,
                registry,
                operatorSources,
                logger,
                environment:
                  boot.config.getOptionalString('auth.environment') ??
                  'development',
              });
            }
            lifecycle.addStartupHook(async () => {
              await verifyRevision(db, revision);
              logger.info('Portal settings revision verified at startup', {
                revision,
                sources,
              });
            });
          },
        });
      },
    });
  },
});
