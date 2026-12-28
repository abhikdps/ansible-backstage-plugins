import {
  createFrontendPlugin,
  createRouteRef,
  ApiBlueprint,
  PageBlueprint,
  AppRootElementBlueprint,
} from '@backstage/frontend-plugin-api';
import { configApiRef } from '@backstage/core-plugin-api';
import { DashboardIcon } from '@backstage/core-components';
import { permissionApiRef } from '@backstage/plugin-permission-react';
import {
  PageAccessBlueprint,
  portalSettingsReadPermission,
} from '@ansible/portal-extension-api/alpha';
import CssBaseline from '@material-ui/core/CssBaseline';
import { compatWrapper } from '@backstage/core-compat-api';
import { createPortalContributionProvider } from '@ansible/portal-extension-host/alpha';
import {
  portalOperationsApiFactory,
  portalEntitlementsApiFactory,
} from '@ansible/portal-extension-api';

const adminSettingsRouteRef = createRouteRef();

/** NFS host: contribution ownership belongs to `portal`, not a contributor. */
export default createFrontendPlugin({
  pluginId: 'portal',
  routes: {
    adminSettings: adminSettingsRouteRef,
    // Intentionally unmounted. This binding prevents Scaffolder from falling
    // back to Catalog Import when a host moves its stock registration button.
    disabledScaffolderRegistration: createRouteRef(),
  },
  extensions: [
    // The active theme owns font faces and body styles in both app shells.
    AppRootElementBlueprint.make({
      name: 'theme-baseline',
      params: { element: compatWrapper(<CssBaseline />) },
    }),
    PageBlueprint.make({
      name: 'landing',
      params: {
        path: '/',
        noHeader: true,
        loader: async () => {
          const { PortalLandingPage } = await import('./PortalLandingPage');
          return compatWrapper(<PortalLandingPage />);
        },
      },
    }),
    PageBlueprint.make({
      name: 'admin-settings',
      params: {
        path: '/admin/settings',
        routeRef: adminSettingsRouteRef,
        noHeader: true,
        title: 'Portal configuration',
        icon: <DashboardIcon fontSize="inherit" />,
        loader: async () => {
          const { AdminSettingsPage } = await import(
            '@ansible/portal-extension-host/alpha'
          );
          return compatWrapper(<AdminSettingsPage />);
        },
      },
    }),
    PageAccessBlueprint.make({
      name: 'admin-settings',
      params: {
        page: 'page:portal/admin-settings',
        authorization: {
          type: 'custom',
          async check({ apis }) {
            const config = apis.get(configApiRef);
            if (!config?.getOptionalBoolean('ansible.portal.settings.enabled'))
              return false;
            const decision = await apis
              .get(permissionApiRef)
              ?.authorize({ permission: portalSettingsReadPermission });
            return decision?.result === 'ALLOW';
          },
        },
      },
    }),
    createPortalContributionProvider(),
    ApiBlueprint.make({
      name: 'operations',
      params: define => define(portalOperationsApiFactory),
    }),
    ApiBlueprint.make({
      name: 'entitlements',
      params: define => define(portalEntitlementsApiFactory),
    }),
  ],
});
