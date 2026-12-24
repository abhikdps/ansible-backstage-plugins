/** @packageDocumentation */
import {
  coreServices,
  createBackendFeatureLoader,
} from '@backstage/backend-plugin-api';
import { ConfigSources } from '@backstage/config-loader';
import type { Config } from '@backstage/config';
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
  portalBootFactory,
  portalRootConfigFactory,
  portalSettingsEnabled,
  verifyPortalSettings,
} from './settings/bootstrap';

export default createBackendFeatureLoader({
  deps: { config: coreServices.rootConfig, logger: coreServices.rootLogger },
  async *loader({ config, logger }) {
    const projected = config.getOptionalString(
      'ansible.portal.settings.projectedRevision',
    );
    if (projected) {
      const boot = await loadPortalBoot(
        ConfigSources.default({ watch: false }),
        logger,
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

    const setup = await readLocalSetup(config);
    if (setup) yield createSetupPlugin(setup);
  },
});
