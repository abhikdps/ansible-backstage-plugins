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
import { ConfigSources, type ConfigSource } from '@backstage/config-loader';
import {
  checkLocalSettingsDatabase,
  hasCompleteAapConfig,
  SETUP_PLUGIN_ID,
} from '../setup/config';
import { settingsKey } from './crypto';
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

    const { baseUrl, token, clientId, clientSecret } = saved.settings;
    const effective = ConfigReader.fromConfigs([
      {
        context: 'portal-settings',
        data: {
          ansible: { rhaap: { baseUrl, token } },
          auth: {
            providers: {
              rhaap: {
                [environment]: { host: baseUrl, clientId, clientSecret },
              },
            },
          },
        },
      },
      ...sourcesAtBoot,
    ]);
    if (!hasCompleteAapConfig(effective)) {
      throw new Error(
        'The selected portal revision and operator configuration do not supply a complete AAP configuration.',
      );
    }

    const env = ConfigReader.fromConfigs(
      sourcesAtBoot.filter(item => item.context === 'env'),
    );
    const keys = [
      'ansible.rhaap.baseUrl',
      'ansible.rhaap.token',
      ...['host', 'clientId', 'clientSecret'].map(
        key => `auth.providers.rhaap.${environment}.${key}`,
      ),
    ];
    const sources: Record<string, ConfigOrigin> = {};
    for (const key of keys) {
      const fallback = config.has(key) ? 'file' : 'database';
      sources[key] = env.has(key) ? 'environment' : fallback;
    }
    return { config: effective, revision, sources };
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
    const { revision, sources } = boot;
    if (!revision) {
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
          },
          async init({ database, lifecycle, logger }) {
            const db = await database.getClient();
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
