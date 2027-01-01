import {
  coreServices,
  createBackendFeatureLoader,
} from '@backstage/backend-plugin-api';
import { ansibleServiceFactory } from './service';
import { rhaapOrganizationServiceFactory } from './organization';
import { requireHostOrganizationResolver } from './hostOrganizationResolver';
import { templatePermissionsServiceFactory } from './templatePermissions';
import { createAapBackendPlugin } from './aapBackendPlugin';
import { supportsPersistentLiveSettings } from '@ansible/portal-plugin-node';
import { AAP_BACKEND_PLUGIN_ID } from '@ansible/aap-common/constants';
import { templateAccessServiceFactory } from './templateAccessService';

export { ansibleServiceFactory } from './service';
export { rhaapOrganizationServiceFactory } from './organization';

/** Install AAP services and the enabled AAP HTTP capabilities. */
export default createBackendFeatureLoader({
  deps: { config: coreServices.rootConfig },
  loader: function* loadAapServices({ config }) {
    yield ansibleServiceFactory;
    const templateAccess =
      config.getOptionalBoolean('ansible.rhaap.enforceTemplateAccess') === true;
    const livePresentation = supportsPersistentLiveSettings(
      config,
      AAP_BACKEND_PLUGIN_ID,
    );
    if (templateAccess) {
      yield templateAccessServiceFactory;
      yield templatePermissionsServiceFactory;
    }
    if (templateAccess || livePresentation)
      yield createAapBackendPlugin({ templateAccess, livePresentation });
    if (
      config.getOptionalBoolean('ansible.rhaap.useHostOrganizationResolver')
    ) {
      yield requireHostOrganizationResolver;
    } else {
      yield rhaapOrganizationServiceFactory;
    }
  },
});
