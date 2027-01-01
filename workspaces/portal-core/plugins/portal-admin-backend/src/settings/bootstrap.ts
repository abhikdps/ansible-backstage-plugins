import {
  coreServices,
  createBackendFeatureLoader,
  createBackendPlugin,
  createServiceFactory,
  createServiceRef,
  type LoggerService,
} from '@backstage/backend-plugin-api';
import express from 'express';
import type { PortalSettingsRegistration } from '@ansible/portal-plugin-node';
import { DatabaseManager } from '@backstage/backend-defaults/database';
import { WinstonLogger } from '@backstage/backend-defaults/rootLogger';
import { ConfigReader, type Config } from '@backstage/config';
import {
  ConfigSources,
  type ConfigSource,
  type ConfigSourceData,
} from '@backstage/config-loader';
import {
  requireSettingsDatabaseFile,
  isLoopback,
  SETUP_PLUGIN_ID,
} from '../setup/config';
import { settingsKey } from './crypto';
import { emptySettingsRegistration, settingsOwners } from './owners';
import { mountAdminSettings } from './adminRouter';
import {
  canBootRevision,
  readRollout,
  rolloutEnabled,
  type RolloutTarget,
} from './rolloutStore';
import { mountRolloutReadiness, rolloutRestart } from './rolloutStatus';
import {
  migrateSettings,
  readLocalRestart,
  readRevision,
  readSelection,
  verifyRevision,
  type SettingsDb,
} from './store';

type ConfigOrigin = 'environment' | 'file' | 'database';

export type PortalBoot = {
  registration: PortalSettingsRegistration;
  config: Config;
  revision?: string;
  sources?: Record<string, ConfigOrigin>;
  operatorSources?: ConfigSourceData[];
  projection?: ConfigSourceData;
  fileBaseline?: boolean;
  deployment?: RolloutTarget;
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
  await requireSettingsDatabaseFile(config);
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
  registration: PortalSettingsRegistration = emptySettingsRegistration,
  stock?: { mountedRevision?: string },
): Promise<PortalBoot> {
  const stream = source.readConfigData();
  const { value } = await stream.next();
  await stream.return();
  return readPortalBoot(value?.configs ?? [], logger, registration, stock);
}

async function readPortalBoot(
  allSources: ConfigSourceData[],
  logger: LoggerService,
  registration: PortalSettingsRegistration,
  stock?: { mountedRevision?: string },
): Promise<PortalBoot> {
  const sourcesAtBoot = allSources.filter(
    source =>
      !new ConfigReader(source.data).has(
        'ansible.portal.settings.projectedRevision',
      ),
  );
  const config = ConfigReader.fromConfigs(sourcesAtBoot);
  if (!portalSettingsEnabled(config)) {
    return { config, registration };
  }

  const environment =
    config.getOptionalString('auth.environment') ?? 'development';
  return withSettingsDatabase(config, logger, async db => {
    const selected = await readSelection(db);
    const profile = registration.profile;
    const rollout =
      stock && rolloutEnabled(config) ? await readRollout(db) : undefined;
    const mounted = stock?.mountedRevision;
    const managed = !!stock && rolloutEnabled(config);
    if (
      selected.mode === 'file' &&
      profile &&
      profile.configurationState(config) !== 'complete'
    ) {
      throw new Error(
        'Restore the complete operator-file settings baseline before startup.',
      );
    }
    if (
      stock &&
      !mounted &&
      managed &&
      rollout?.active_revision &&
      !(rollout.state === 'restoring' && rollout.previous_mode !== 'revision')
    ) {
      throw new Error(
        'Mount the authorized Portal deployment revision before startup.',
      );
    }
    if (stock ? !mounted : selected.mode !== 'revision') {
      const fileBaseline = profile?.configurationState(config) === 'complete';
      return {
        config,
        registration,
        ...(fileBaseline && { fileBaseline, operatorSources: sourcesAtBoot }),
        ...(managed && {
          deployment: { mode: fileBaseline ? 'file' : 'setup', revision: null },
        }),
      };
    }
    const revision = mounted ?? selected.selected_revision;
    if (!revision) {
      throw new Error('Portal settings require a selected revision.');
    }
    if (
      mounted &&
      !(managed
        ? canBootRevision(rollout, mounted) ||
          ((!rollout || rollout.state === 'idle') &&
            selected.verified_revision === mounted)
        : selected.selected_revision === mounted)
    ) {
      throw new Error(
        'The mounted Portal settings revision is not authorized for this deployment.',
      );
    }
    const saved = await readRevision(
      db,
      revision,
      settingsKey(),
      profile?.decodeLegacy,
    );
    if (saved.environment !== environment) {
      throw new Error(
        'The selected portal revision belongs to a different OAuth environment.',
      );
    }

    const owners = settingsOwners(sourcesAtBoot, environment, registration);
    for (const section of profile?.requiredSections ?? []) {
      if (!owners.sections.has(section)) {
        throw new Error(
          'Restore the required Portal settings contribution before startup.',
        );
      }
    }
    if (
      !registration.owners.length &&
      Object.keys(saved.document).some(
        key => !['version', 'setupContributions'].includes(key),
      )
    ) {
      throw new Error(
        'Load the Portal settings owner catalog before projecting this revision.',
      );
    }
    const projection = owners.project(saved.document, section => {
      logger.warn('Saved settings contribution is inactive.', { section });
    });
    const effective = ConfigReader.fromConfigs([projection, ...sourcesAtBoot]);
    if (profile && profile.configurationState(effective) !== 'complete') {
      throw new Error(
        'The selected portal revision and operator configuration do not supply a complete sign-in configuration.',
      );
    }

    const sources: Record<string, ConfigOrigin> = {};
    for (const { paths } of owners.sections.values()) {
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
      projection,
      registration,
      ...(managed && { deployment: { mode: 'revision', revision } }),
    };
  });
}

export function createPortalBootFactory(
  registration: PortalSettingsRegistration,
) {
  return createServiceFactory({
    service: portalBootRef,
    deps: {},
    async factory() {
      const logger = WinstonLogger.create({
        meta: { service: 'portal-settings-bootstrap' },
      });
      return loadPortalBoot(
        ConfigSources.default({ watch: false }),
        logger,
        registration,
      );
    },
  });
}

export const portalRootConfigFactory = createServiceFactory({
  service: coreServices.rootConfig,
  deps: { boot: portalBootRef },
  factory: ({ boot }) => boot.config,
});

export function createRunningSettingsPlugin(
  boot: PortalBoot,
  localRestart = false,
) {
  const { revision, sources, operatorSources, fileBaseline, deployment } = boot;
  if ((!revision && !fileBaseline) || !operatorSources) {
    return undefined;
  }
  return createBackendPlugin({
    pluginId: SETUP_PLUGIN_ID,
    register(env) {
      env.registerInit({
        deps: {
          database: coreServices.database,
          lifecycle: coreServices.rootLifecycle,
          logger: coreServices.logger,
          router: coreServices.httpRouter,
          discovery: coreServices.discovery,
          auth: coreServices.auth,
          httpAuth: coreServices.httpAuth,
          permissions: coreServices.permissions,
          registry: coreServices.permissionsRegistry,
        },
        async init({
          database,
          lifecycle,
          logger,
          router,
          discovery,
          auth,
          httpAuth,
          permissions,
          registry,
        }) {
          const db = await database.getClient();
          await migrateSettings(db);
          let running = false;
          if (deployment) {
            mountRolloutReadiness(router, deployment, () => running);
            lifecycle.addStartupHook(async () => {
              running = true;
            });
          }
          if (revision || deployment) {
            const status = express.Router();
            status.get('/setup/status', async (_request, response) => {
              const supervisorRestart = localRestart
                ? await readLocalRestart(db)
                : undefined;
              const restart = deployment
                ? rolloutRestart(await readRollout(db))
                : supervisorRestart;
              const activating =
                deployment &&
                restart?.revision === revision &&
                restart?.state === 'starting';
              response.set('Cache-Control', 'no-store').json(
                running && !activating
                  ? {
                      state: 'running',
                      revision: revision ?? null,
                      ...(restart && {
                        restart: {
                          revision: restart.revision,
                          state: restart.state,
                        },
                      }),
                    }
                  : { state: 'pending-restart' },
              );
            });
            router.addAuthPolicy({
              path: '/setup/status',
              allow: 'unauthenticated',
            });
            router.use(status as unknown as Parameters<typeof router.use>[0]);
            if (revision) {
              lifecycle.addStartupHook(async () => {
                if (!deployment) await verifyRevision(db, revision);
                running = true;
                logger.info('Portal settings revision verified at startup', {
                  revision,
                  sources,
                });
              });
            }
          }
          if (boot.config.getOptionalBoolean('permission.enabled')) {
            const signIn =
              deployment && boot.registration.profile?.signInStatus;
            mountAdminSettings({
              db,
              router,
              httpAuth,
              auth,
              discovery,
              permissions,
              registry,
              operatorSources,
              logger,
              localRestart,
              fileBaseline,
              runningRevision: revision,
              deployment,
              readSignInReady:
                signIn &&
                (async () => {
                  try {
                    const url = `${await discovery.getBaseUrl(signIn.pluginId)}${signIn.path}`;
                    const response = await fetch(url, {
                      redirect: 'error',
                      signal: AbortSignal.timeout(2000),
                    });
                    if (!response.ok) {
                      await response.body?.cancel();
                      return undefined;
                    }
                    return (await response.json()).ready === true;
                  } catch {
                    return undefined;
                  }
                }),
              registration: boot.registration,
              environment:
                boot.config.getOptionalString('auth.environment') ??
                'development',
            });
          }
        },
      });
    },
  });
}

export const verifyPortalSettings = createBackendFeatureLoader({
  deps: { boot: portalBootRef },
  *loader({ boot }) {
    const config = boot.config;
    const localRestart =
      !!boot.revision &&
      process.env.PORTAL_SUPERVISED_RESTART === '1' &&
      process.env.NODE_ENV !== 'production' &&
      config.getOptionalBoolean('ansible.portal.onboarding.localDev') ===
        true &&
      isLoopback(config.getOptionalString('backend.listen.host') ?? '') &&
      [
        config.getString('app.baseUrl'),
        config.getString('backend.baseUrl'),
      ].every(url => isLoopback(new URL(url).hostname));
    const feature = createRunningSettingsPlugin(boot, localRestart);
    if (feature) yield feature;
  },
});
