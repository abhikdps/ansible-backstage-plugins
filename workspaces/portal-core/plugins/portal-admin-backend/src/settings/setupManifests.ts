import type { Config } from '@backstage/config';
import type {
  SetupSettingsManifest,
  SetupSettingsSchema,
} from '@ansible/portal-extension-common';

const identifier = /^[a-z][a-z0-9-]{0,62}$/;

function isIdentifier(value: string) {
  return identifier.test(value) && !Object.hasOwn(Object.prototype, value);
}

/** Deployment-provided declarations are available before owner services start. */
export function readSetupManifests(config: Config) {
  const manifests = new Map<string, SetupSettingsManifest & { path: string }>();
  const destinations = new Set<string>();
  const entries =
    config.getOptionalConfigArray('ansible.portal.onboarding.contributions') ??
    [];
  for (const entry of entries) {
    if (entry.getOptionalBoolean('enabled') === false) continue;
    const owner = entry.getString('owner');
    const configKey = entry.getString('configKey');
    const id = entry.getString('id');
    const sectionId = id.slice(owner.length + 1);
    const path = `ansible.pluginSettings.${owner}.${configKey}`;
    if (
      !isIdentifier(owner) ||
      !isIdentifier(configKey) ||
      !id.startsWith(`${owner}.`) ||
      !isIdentifier(sectionId) ||
      entry.getNumber('version') !== 1 ||
      manifests.has(id) ||
      destinations.has(path)
    ) {
      throw new Error('Invalid or duplicate Portal setup contribution.');
    }

    destinations.add(path);
    manifests.set(id, {
      id,
      owner,
      configKey,
      path,
      version: 1,
      title: entry.getString('title'),
      category: entry.getString('category'),
      schema: entry.getConfig('schema').get() as unknown as SetupSettingsSchema,
      secretFields: entry.getOptionalStringArray('secretFields'),
    });
  }
  return manifests;
}
