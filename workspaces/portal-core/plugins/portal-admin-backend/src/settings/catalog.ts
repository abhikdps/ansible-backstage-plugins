import { createRequire } from 'node:module';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { PortalSettingsRegistration } from '@ansible/portal-plugin-node';

/** The deployment mounts this release artifact alongside its trusted plugin configuration. */
export function loadSettingsCatalog(): PortalSettingsRegistration | undefined {
  const path = process.env.PORTAL_SETTINGS_CATALOG;
  if (!path) return undefined;
  if (!isAbsolute(path) || !path.endsWith('.cjs'))
    throw new Error('Specify an absolute deployment settings catalog path.');
  const resolved = realpathSync(path);
  const info = lstatSync(resolved);
  if (
    !info.isFile() ||
    (info.mode & 0o022) !== 0 ||
    (info.uid !== 0 && info.uid !== process.getuid?.())
  ) {
    throw new Error('Use a deployment-owned settings catalog file.');
  }
  const { portalSettingsRegistration: registration } = createRequire(
    __filename,
  )(resolved) as { portalSettingsRegistration?: PortalSettingsRegistration };
  if (
    !registration?.profile ||
    typeof registration.profile.configurationState !== 'function' ||
    !Array.isArray(registration.owners) ||
    !registration.owners.length ||
    registration.owners.some(owner => typeof owner !== 'function')
  ) {
    throw new Error('Invalid deployment settings contributor catalog.');
  }
  return registration;
}
