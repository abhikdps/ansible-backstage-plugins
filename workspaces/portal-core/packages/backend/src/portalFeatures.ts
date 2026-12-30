import {
  coreServices,
  createBackendFeatureLoader,
} from '@backstage/backend-plugin-api';
import {
  readLocalSetup,
  portalSettingsEnabled,
} from '@ansible/portal-admin-backend';

import { portalSettingsRegistration } from './settingsComposition';

export default createBackendFeatureLoader({
  deps: { config: coreServices.rootConfig },
  async *loader({ config }) {
    const setup = await readLocalSetup(
      config,
      portalSettingsRegistration.profile,
    );
    if (setup) {
      return;
    }

    yield import('@ansible/aap-backend');

    yield import('@backstage/plugin-app-backend');
    yield import('@backstage/plugin-proxy-backend');
    yield import('@backstage/plugin-scaffolder-backend');
    yield import('@backstage/plugin-scaffolder-backend-module-github');
    yield import('@backstage/plugin-scaffolder-backend-module-gitlab');
    yield import('@backstage/plugin-techdocs-backend');

    // auth plugin
    yield import('@backstage/plugin-auth-backend');
    yield import('./authModuleGithubProvider');
    yield import(
      '@ansible/backstage-plugin-auth-backend-module-rhaap-provider'
    );
    // yield import('@backstage/plugin-auth-backend-module-github-provider');
    yield import('@backstage/plugin-auth-backend-module-gitlab-provider');
    // See https://backstage.io/docs/backend-system/building-backends/migrating#the-auth-plugin
    if (!portalSettingsEnabled(config) || config.has('auth.providers.guest')) {
      yield import('@backstage/plugin-auth-backend-module-guest-provider');
    }
    // See https://backstage.io/docs/auth/guest/provider

    // catalog plugin
    yield import('@backstage/plugin-catalog-backend');
    yield import(
      '@backstage/plugin-catalog-backend-module-scaffolder-entity-model'
    );

    // See https://backstage.io/docs/features/software-catalog/configuration#subscribing-to-catalog-errors
    yield import('@backstage/plugin-catalog-backend-module-logs');

    // RBAC supplies the policy; permission-backend still mounts the /api/permission routes (required by catalog).
    yield import('@backstage/plugin-permission-backend');
    yield import('@backstage-community/plugin-rbac-backend');

    // search plugin
    yield import('@backstage/plugin-search-backend');

    // search engine
    // See https://backstage.io/docs/features/search/search-engines
    yield import('@backstage/plugin-search-backend-module-pg');

    // search collators
    yield import('@backstage/plugin-search-backend-module-catalog');
    yield import('@backstage/plugin-search-backend-module-techdocs');

    // kubernetes
    yield import('@backstage/plugin-kubernetes-backend');

    // signals plugin — real-time sync status push to frontend
    yield import('@backstage/plugin-signals-backend');

    yield import('@ansible/backstage-plugin-catalog-backend-module-aap');
    yield import(
      '@ansible/backstage-plugin-catalog-backend-module-rhaap-user-provisioner'
    );
    yield import('@ansible/plugin-scaffolder-backend-module-aap');
    yield import('@ansible/backstage-plugin-catalog-backend-module-content');
    yield import(
      '@ansible/plugin-scaffolder-backend-module-content-development'
    );

    // Automation content — OCI registry content provider and content API
    yield import('@ansible/plugin-catalog-backend-module-automation-content');
    yield import('@ansible/plugin-automation-content-backend');

    // Portal health aggregation — exposes GET /api/portal-health/status
    yield import('@ansible/portal-health-backend');
    yield import('@ansible/portal-operations-backend/alpha');

    // Compliance — scanning, findings review, and selective remediation
    yield import('@ansible/plugin-compliance-backend');
  },
});
