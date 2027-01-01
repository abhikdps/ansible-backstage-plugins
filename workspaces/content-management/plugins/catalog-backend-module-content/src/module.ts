import {
  CATALOG_PROVIDERS_CONTENT,
  runWithCatalogProvidersConfigRoot,
} from './catalogProviderConfig';
import { assertContentCatalogEntryAllowed } from './catalogEntryGuard';
import {
  coreServices,
  createBackendModule,
} from '@backstage/backend-plugin-api';
import { CatalogClient } from '@backstage/catalog-client';
import { makeValidator } from '@backstage/catalog-model';
import { catalogProcessingExtensionPoint } from '@backstage/plugin-catalog-node';
import { catalogModelExtensionPoint } from '@backstage/plugin-catalog-node/alpha';

import { portalCatalogStatusSourcesServiceRef } from '@ansible/portal-plugin-node';
import { contentCatalogRegistration } from './contentCatalogRegistration';
import { createRouter, getContentSyncStatus } from './router';
import { livePahEnabled, livePahPath } from './pah/config';
import { createLivePah } from './pah/liveService';
import { createLiveSettingsRouter } from '@ansible/portal-plugin-node';
import { ensureLiveSyncMode } from './liveSync/store';
import { liveGitEnabled, liveGitPath } from './git/config';
import { createLiveGit } from './git/liveGit';

export function createContentCatalogModule(
  slice: 'content' | 'content-contributor',
) {
  return createBackendModule({
    pluginId: 'catalog',
    moduleId: slice,
    register(reg) {
      reg.registerInit({
        deps: {
          logger: coreServices.logger,
          config: coreServices.rootConfig,
          scheduler: coreServices.scheduler,
          database: coreServices.database,
          lifecycle: coreServices.rootLifecycle,
          catalogProcessing: catalogProcessingExtensionPoint,
          catalogModel: catalogModelExtensionPoint,
          httpRouter: coreServices.httpRouter,
          httpAuth: coreServices.httpAuth,
          userInfo: coreServices.userInfo,
          auth: coreServices.auth,
          permissions: coreServices.permissions,
          discovery: coreServices.discovery,
          statusSources: portalCatalogStatusSourcesServiceRef,
        },
        async init({
          logger,
          config,
          scheduler,
          database,
          lifecycle,
          catalogProcessing,
          catalogModel,
          httpRouter,
          discovery,
          statusSources,
          ...services
        }) {
          assertContentCatalogEntryAllowed(slice);
          const useLivePah = livePahEnabled(config);
          const useLiveGit = liveGitEnabled(config);
          await ensureLiveSyncMode(database, useLivePah, 'pah', 'PAH');
          await ensureLiveSyncMode(
            database,
            useLiveGit,
            'git',
            'Git discovery',
          );
          const providers = await runWithCatalogProvidersConfigRoot(
            CATALOG_PROVIDERS_CONTENT,
            () =>
              contentCatalogRegistration.createProviders({
                config,
                logger,
                scheduler,
              }),
          );
          const deps = { config, database, lifecycle, logger, scheduler };
          const livePah = useLivePah ? await createLivePah(deps) : undefined;
          const liveGit = useLiveGit ? await createLiveGit(deps) : undefined;
          const all = [
            ...(livePah?.entityProviders ?? []),
            ...(liveGit?.entityProviders ?? []),
            ...providers.pahCollectionProviders,
            ...providers.ansibleGitContentsProviders,
          ];
          if (all.length) catalogProcessing.addEntityProvider(...all);
          catalogModel.setFieldValidators(
            makeValidator({
              isValidEntityName: (value: string) => {
                return (
                  typeof value === 'string' &&
                  value.length >= 1 &&
                  value.length <= 63 &&
                  /^[\w@+.-]+$/i.test(value)
                );
              },
            }),
          );
          let ready = false;
          statusSources.register({
            id: 'content.catalog-sync',
            source: {
              isReady: () => ready,
              getStatus: () =>
                getContentSyncStatus({
                  ...providers,
                  pahCollectionProviders:
                    livePah?.cachedProviders() ??
                    providers.pahCollectionProviders,
                  ansibleGitContentsProviders:
                    liveGit?.cachedProviders() ??
                    providers.ansibleGitContentsProviders,
                }),
            },
          });
          const externalAccessConfig = config
            .getOptionalConfig('backend')
            ?.getOptionalConfig('auth')
            ?.getOptionalConfigArray('externalAccess');
          const allowedExternalAccessSubjects: string[] = [];
          if (externalAccessConfig) {
            for (const entry of externalAccessConfig) {
              const subject = entry.getOptionalString('options.subject');
              if (subject) allowedExternalAccessSubjects.push(subject);
            }
          }
          httpRouter.use(
            (await createRouter({
              slice,
              statusSources,
              logger,
              config,
              scheduler,
              ...services,
              ...providers,
              getLivePahProviders: livePah?.providers,
              getLiveGitProviders: liveGit?.providers,
              catalogClient: new CatalogClient({ discoveryApi: discovery }),
              allowedExternalAccessSubjects:
                allowedExternalAccessSubjects.length
                  ? allowedExternalAccessSubjects
                  : undefined,
            })) as any,
          );
          for (const [path, service] of [
            [livePahPath, livePah],
            [liveGitPath, liveGit],
          ] as const) {
            if (service) {
              httpRouter.use(
                createLiveSettingsRouter(
                  path,
                  service,
                  services.httpAuth,
                ) as unknown as Parameters<typeof httpRouter.use>[0],
              );
            }
          }
          ready = true;
        },
      });
    },
  });
}

export const catalogModuleContent = createContentCatalogModule('content');
export const catalogModuleContentContributor = createContentCatalogModule(
  'content-contributor',
);
