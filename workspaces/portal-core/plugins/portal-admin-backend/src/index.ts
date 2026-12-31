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
import { loadSettingsCatalog } from './settings/catalog';
import { rolloutEnabled } from './settings/rolloutStore';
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
  stock = false,
) {
  return createBackendFeatureLoader({
    deps: { config: coreServices.rootConfig, logger: coreServices.rootLogger },
    async *loader({ config, logger }) {
      const catalog = stock
        ? (loadSettingsCatalog() ?? registration)
        : registration;
      if (rolloutEnabled(config) && !catalog.profile)
        throw new Error(
          'Install the trusted settings contributor catalog before enabling deployment rollout.',
        );
      const projected = config.getOptionalString(
        'ansible.portal.settings.projectedRevision',
      );
      if (
        projected ||
        (stock &&
          catalog.profile &&
          config.getOptionalBoolean('ansible.portal.settings.enabled'))
      ) {
        const boot = await loadPortalBoot(
          ConfigSources.default({ watch: false }),
          logger,
          catalog,
          { mountedRevision: projected },
        );
        if (projected && (boot.revision !== projected || !boot.projection)) {
          throw new Error(
            'Regenerate the Portal settings file from the selected revision.',
          );
        }
        if (
          boot.projection &&
          !matchesProjection(config, boot.config, boot.projection.data)
        ) {
          throw new Error(
            'The projected settings file does not match the effective Portal revision.',
          );
        }
        const feature = createRunningSettingsPlugin(boot);
        if (feature) {
          yield feature;
          return;
        }
      }

      // A stock host supplies its install catalog before enrolling a setup
      // session. The bundled product already passes its registration here.
      if (
        !catalog.profile &&
        !catalog.owners.length &&
        !config
          .getOptionalConfigArray('ansible.portal.onboarding.contributions')
          ?.some(entry => entry.getOptionalBoolean('enabled') !== false)
      )
        return;
      const setup = await readLocalSetup(config, catalog.profile);
      if (setup) yield createSetupPlugin(setup, catalog);
    },
  });
}

export default createPortalAdminPlugin(emptySettingsRegistration, true);
