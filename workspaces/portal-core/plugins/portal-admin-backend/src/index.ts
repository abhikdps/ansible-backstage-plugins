/** @packageDocumentation */
import {
  coreServices,
  createBackendFeatureLoader,
} from '@backstage/backend-plugin-api';
import { ConfigSources } from '@backstage/config-loader';
import type { Config } from '@backstage/config';
import type { PortalSettingsRegistration } from '@ansible/portal-plugin-node';
import { emptySettingsRegistration } from './settings/owners';
import { readLocalSetup } from './setup/config';
import { createSetupPlugin } from './setup/plugin';
import {
  createRunningSettingsPlugin,
  loadPortalBoot,
} from './settings/bootstrap';

function matchesProjection(
  actual: Config,
  expected: Config,
  value: unknown,
  path: string[] = [],
): boolean {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value).every(([key, entry]) =>
      matchesProjection(actual, expected, entry, [...path, key]),
    );
  }
  const key = path.join('.');
  return (
    JSON.stringify(actual.getOptional(key)) ===
    JSON.stringify(expected.getOptional(key))
  );
}

export { readLocalSetup };
export {
  createPortalBootFactory,
  portalRootConfigFactory,
  portalSettingsEnabled,
  verifyPortalSettings,
} from './settings/bootstrap';

export function createPortalAdminPlugin(
  registration: PortalSettingsRegistration,
) {
  return createBackendFeatureLoader({
    deps: { config: coreServices.rootConfig, logger: coreServices.rootLogger },
    async *loader({ config, logger }) {
      const projected = config.getOptionalString(
        'ansible.portal.settings.projectedRevision',
      );
      if (projected) {
        const boot = await loadPortalBoot(
          ConfigSources.default({ watch: false }),
          logger,
          registration,
        );
        if (boot.revision !== projected || !boot.projection) {
          throw new Error(
            'Regenerate the Portal settings file from the selected revision.',
          );
        }
        if (!matchesProjection(config, boot.config, boot.projection.data)) {
          throw new Error(
            'The projected settings file does not match the effective Portal revision.',
          );
        }
        const feature = createRunningSettingsPlugin(boot);
        if (feature) yield feature;
        return;
      }

      // A stock host supplies its install catalog before enrolling a setup
      // session. The bundled product already passes its registration here.
      if (
        !registration.profile &&
        !registration.owners.length &&
        !config
          .getOptionalConfigArray('ansible.portal.onboarding.contributions')
          ?.some(entry => entry.getOptionalBoolean('enabled') !== false)
      )
        return;
      const setup = await readLocalSetup(config, registration.profile);
      if (setup) yield createSetupPlugin(setup, registration);
    },
  });
}

export default createPortalAdminPlugin(emptySettingsRegistration);
