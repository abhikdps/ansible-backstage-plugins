import {
  coreServices,
  createBackendModule,
} from '@backstage/backend-plugin-api';
import { catalogProcessingExtensionPoint } from '@backstage/plugin-catalog-node';
import { redactorForConnections } from '@ansible/automation-content-common';
import { OCIRegistryEntityProvider } from './OCIRegistryEntityProvider';
import { readRegistryConfigs } from './config';
import { defaultContentTypes } from './contentTypes';
import { registerLiveOciCatalog } from './liveCatalog';
import { ensureLiveSyncMode } from '@ansible/backstage-plugin-catalog-backend-module-content/liveSync';
import { liveOciEnabled } from '@ansible/backstage-plugin-catalog-backend-module-content/ociSettings';

/**
 * Registers an entity provider per configured OCI registry.
 *
 * Registries are data: adding one is a config change, never a code change. That is the
 * requirement that the content experience work against any OCI-compliant registry,
 * expressed as a wiring decision.
 */
export const catalogModuleAutomationContent = createBackendModule({
  pluginId: 'catalog',
  moduleId: 'automation-content',
  register(env) {
    env.registerInit({
      deps: {
        catalog: catalogProcessingExtensionPoint,
        config: coreServices.rootConfig,
        logger: coreServices.logger,
        scheduler: coreServices.scheduler,
        database: coreServices.database,
        lifecycle: coreServices.rootLifecycle,
        auth: coreServices.auth,
        discovery: coreServices.discovery,
      },
      async init({ catalog, ...services }) {
        const { config, logger, scheduler } = services;
        const live = liveOciEnabled(config);
        await ensureLiveSyncMode(services.database, live, 'oci', 'OCI');
        if (live) {
          const providers = await registerLiveOciCatalog(services);
          catalog.addEntityProvider(...providers);
          return;
        }
        const registries = readRegistryConfigs(config);
        if (registries.length === 0) {
          logger.info('automation-content: no OCI registries configured');
          return;
        }

        const contentTypes = defaultContentTypes();

        // One redactor across every provider: any provider's client can mint
        // a bearer token at runtime, and every provider's logs, errors and
        // entities must recognise it.
        const redactor = redactorForConnections(
          registries.map(registry => registry.connection),
        );

        for (const {
          connection,
          schedule,
          owner,
          system,
          repositoryTags,
        } of registries) {
          const provider = new OCIRegistryEntityProvider({
            connection,
            contentTypes,
            logger,
            owner,
            repositoryTags,
            system,
            taskRunner: scheduler.createScheduledTaskRunner(schedule),
            redactor,
          });
          catalog.addEntityProvider(provider);
          logger.info(
            `automation-content: registered provider for ${connection.name}`,
          );
        }
      },
    });
  },
});
