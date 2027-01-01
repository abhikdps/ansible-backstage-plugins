import { AAP_BACKEND_PLUGIN_ID } from '@ansible/aap-common/constants';
import { aapTemplateAccessServiceRef } from '@ansible/aap-node';
import {
  coreServices,
  createBackendPlugin,
  type HttpRouterService,
} from '@backstage/backend-plugin-api';
import { createTemplateAccessRouter } from './templateAccessRouter';
import { createPresentationSettingsRouter } from './presentationSettings';

export function createAapBackendPlugin(options: {
  templateAccess: boolean;
  livePresentation: boolean;
}) {
  return createBackendPlugin({
    pluginId: AAP_BACKEND_PLUGIN_ID,
    register(reg) {
      const deps = {
        config: coreServices.rootConfig,
        database: coreServices.database,
        httpAuth: coreServices.httpAuth,
        httpRouter: coreServices.httpRouter,
      };
      type Handler = Parameters<HttpRouterService['use']>[0];

      async function mountPresentation({
        httpRouter,
        ...services
      }: Parameters<typeof createPresentationSettingsRouter>[0] & {
        httpRouter: HttpRouterService;
      }) {
        if (options.livePresentation) {
          // Backstage and the plugin resolve different Express declaration majors.
          const router = await createPresentationSettingsRouter(services);
          httpRouter.use(router as unknown as Handler);
        }
      }

      if (options.templateAccess) {
        reg.registerInit({
          deps: { ...deps, templateAccess: aapTemplateAccessServiceRef },
          async init({ templateAccess, ...services }) {
            await mountPresentation(services);
            const router = createTemplateAccessRouter({
              httpAuth: services.httpAuth,
              templateAccess,
            });
            services.httpRouter.use(router as unknown as Handler);
          },
        });
      } else {
        reg.registerInit({ deps, init: mountPresentation });
      }
    },
  });
}
