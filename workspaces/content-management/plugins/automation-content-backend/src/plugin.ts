import {
  coreServices,
  createBackendPlugin,
  resolvePackagePath,
} from '@backstage/backend-plugin-api';
import { metricsServiceRef } from '@backstage/backend-plugin-api/alpha';
import {
  defaultContentTypes,
  readRegistryConfigs,
} from '@ansible/plugin-catalog-backend-module-automation-content';
import { automationContentPermissions } from '@ansible/automation-content-common/permissions';
import {
  liveOciManualRefreshPath,
  ociManualRefreshDefault,
  ociManualRefreshPath,
  ociManualRefreshSettings,
} from '@ansible/automation-content-common/adminSettings';
import { ContentStore, type TagChange } from './ContentStore';
import { auditResource, auditTagChanges, startRefreshAudit } from './audit';
import { createRouter, registryRefreshTaskId } from './router';
import { registerAll } from './taskRegistration';
import { createLiveRegistries } from './liveRegistries';
import {
  booleanLiveValues,
  createLiveSettingsRouter,
  createLiveSettingsStore,
  readLiveOperatorSettings,
  supportsPersistentLiveSettings,
} from '@ansible/portal-plugin-node';
import { ensureLiveSyncMode } from '@ansible/backstage-plugin-catalog-backend-module-content/liveSync';
import { liveOciEnabled } from '@ansible/backstage-plugin-catalog-backend-module-content/ociSettings';
import express from 'express';
import {
  createContentScheduler,
  DRIFT_POLL_TASK_ID,
  STORE_REFRESH_TASK_ID,
} from './scheduler';

const migrationsDir = resolvePackagePath(
  '@ansible/plugin-automation-content-backend',
  'migrations',
);

/**
 * The automation content API.
 *
 * Serves content discovery, documentation and requirements resolution over the same
 * universal model the catalog provider uses, so the Portal UI, the MCP endpoint and an
 * agent all read one schema rather than each deriving their own.
 */
export const automationContentPlugin = createBackendPlugin({
  pluginId: 'automation-content',
  register(env) {
    env.registerInit({
      deps: {
        config: coreServices.rootConfig,
        database: coreServices.database,
        logger: coreServices.logger,
        httpRouter: coreServices.httpRouter,
        httpAuth: coreServices.httpAuth,
        permissions: coreServices.permissions,
        permissionsRegistry: coreServices.permissionsRegistry,
        auditor: coreServices.auditor,
        rootLifecycle: coreServices.rootLifecycle,
        pluginMetadata: coreServices.pluginMetadata,
        metrics: metricsServiceRef,
      },
      async init({
        config,
        database,
        logger,
        httpRouter,
        httpAuth,
        permissions,
        permissionsRegistry,
        auditor,
        rootLifecycle,
        pluginMetadata,
        metrics,
      }) {
        const knex = await database.getClient();

        if (!database.migrations?.skip) {
          await knex.migrate.latest({
            directory: migrationsDir,
          });
        }
        const registries = readRegistryConfigs(config);

        const loggerAdapter = {
          info: (m: string) => logger.info(m),
          warn: (m: string) => logger.warn(m),
          debug: (m: string) => logger.debug(m),
        };
        const store = new ContentStore(
          registries.map(({ connection }) => connection),
          knex as any,
          loggerAdapter,
          defaultContentTypes(),
          new Map(
            registries.map(({ connection, owner }) => [connection.name, owner]),
          ),
          new Map(
            registries.map(({ connection, repositoryTags }) => [
              connection.name,
              repositoryTags,
            ]),
          ),
        );

        const scheduler = createContentScheduler({
          database,
          logger,
          httpRouter,
          rootLifecycle,
          pluginMetadata,
          metrics,
        });
        const manualSyncEnabled =
          config.getOptionalBoolean(ociManualRefreshPath) ??
          ociManualRefreshDefault;

        // Every route requires a signed-in user or service token except the
        // liveness probe (#977). GET /health answers a bare status only (#958).
        httpRouter.addAuthPolicy({ path: '/health', allow: 'unauthenticated' });

        async function auditScheduledOutcome(
          action: 'scheduled-refresh' | 'scheduled-poll',
          registry: string,
          outcome: 'committed' | 'retained' | 'checked',
          changes: readonly TagChange[],
        ): Promise<void> {
          try {
            const event = await startRefreshAudit(auditor, {
              action,
              principal: 'service:automation-content/scheduler',
              resource: auditResource(registry),
            });
            await event.success({
              meta: { outcome, changes: auditTagChanges(changes) },
            });
          } catch {
            logger.warn(
              'Scheduled reconciliation audit could not be confirmed',
            );
          }
        }

        const liveEnabled = liveOciEnabled(config);
        await ensureLiveSyncMode(
          database,
          liveEnabled,
          'oci',
          'OCI',
          'Automation Content',
        );
        const live = liveEnabled
          ? await createLiveRegistries({
              config,
              database,
              scheduler,
              httpAuth,
              inventory: store,
              observe: (name, ok, changes) =>
                auditScheduledOutcome(
                  'scheduled-refresh',
                  name,
                  ok ? 'committed' : 'retained',
                  changes,
                ),
            })
          : undefined;

        let readManualSyncEnabled: (() => Promise<boolean>) | undefined;
        if (supportsPersistentLiveSettings(config, pluginMetadata.getId())) {
          const operator = await readLiveOperatorSettings();
          const locked = operator.has(ociManualRefreshPath);
          const owner = await createLiveSettingsStore(database);
          const manual = await owner.section({
            id: ociManualRefreshSettings.id,
            locked,
            ...booleanLiveValues(
              'enabled',
              locked
                ? undefined
                : config.getOptionalBoolean(ociManualRefreshPath),
            ),
          });
          const manualRouter = createLiveSettingsRouter(
            liveOciManualRefreshPath,
            manual,
            httpAuth,
          );
          httpRouter.use(
            manualRouter as unknown as Parameters<typeof httpRouter.use>[0],
          );
          readManualSyncEnabled = async () => {
            if (locked)
              return (
                operator.config.getOptionalBoolean(ociManualRefreshPath) ??
                ociManualRefreshDefault
              );
            const { values } = await manual.read();
            return typeof values.enabled === 'boolean'
              ? values.enabled
              : ociManualRefreshDefault;
          };
        }

        permissionsRegistry.addPermissions(automationContentPermissions);
        const routes = await createRouter({
          db: store,
          logger,
          httpAuth,
          permissions,
          scheduler,
          auditor,
          manualSyncEnabled,
          readManualSyncEnabled,
          queueRefresh: live?.queue,
        });
        if (live) {
          const liveRouter = express.Router();
          liveRouter.use(live.router);
          liveRouter.use((request, _response, next) => {
            if (request.path === '/health') {
              next();
              return;
            }
            void live.applyPolicy().then(() => next(), next);
          });
          liveRouter.use(routes);
          httpRouter.use(liveRouter);
        } else {
          httpRouter.use(routes);
        }

        // Cheap drift check between full refreshes. Lists tags and HEADs each one —
        // no bodies, no blobs — and only triggers a real refresh when the
        // tag-to-digest map actually differs. Without this, a push into the registry
        // is invisible for up to a full refresh interval.
        await scheduler.scheduleTask({
          id: DRIFT_POLL_TASK_ID,
          frequency: { hours: 2 },
          timeout: { minutes: 5 },
          initialDelay: { seconds: 45 },
          fn: async () => {
            await live?.applyPolicy();
            const { checked, refreshed, requests } = await store.pollAll(
              (name, result) => {
                const incompleteOrUnchanged = result.changed
                  ? 'retained'
                  : 'checked';
                return auditScheduledOutcome(
                  'scheduled-poll',
                  name,
                  result.refreshed ? 'committed' : incompleteOrUnchanged,
                  result.changes ?? [],
                );
              },
            );
            if (refreshed > 0) {
              logger.info(
                `drift poll: ${refreshed}/${checked} registr(ies) refreshed ` +
                  `(${requests} cheap requests)`,
              );
            } else {
              logger.debug(
                `drift poll: no changes (${requests} cheap requests)`,
              );
            }
          },
        });

        if (live) return;

        await scheduler.scheduleTask({
          id: STORE_REFRESH_TASK_ID,
          frequency: { hours: 24 },
          timeout: { minutes: 10 },
          initialDelay: { seconds: 30 },
          fn: async () => {
            const { artifacts, items } = await store.refreshAll(
              (name, result) =>
                auditScheduledOutcome(
                  'scheduled-refresh',
                  name,
                  result.ok ? 'committed' : 'retained',
                  result.changes ?? [],
                ),
            );
            logger.info(
              `content store refreshed: ${artifacts} artifacts, ${items} content items`,
            );
          },
        });

        // Every registry gets its refresh task registered; one failure does
        // not stop the rest, and the whole batch fails loudly together.
        await registerAll(
          registries.map(({ connection, schedule }) => async () => {
            await scheduler.scheduleTask({
              id: registryRefreshTaskId(connection.name),
              frequency: schedule.frequency,
              timeout: schedule.timeout,
              initialDelay: schedule.initialDelay ?? { seconds: 30 },
              fn: async () => {
                const result = await store.refreshRegistry(connection.name);
                await auditScheduledOutcome(
                  'scheduled-refresh',
                  connection.name,
                  result.ok ? 'committed' : 'retained',
                  result.changes ?? [],
                );
                logger.info(
                  `registry '${connection.name}' refreshed: ${result.discovered} artifacts, ok=${result.ok}`,
                );
              },
            });
          }),
        );
      },
    });
  },
});
