import { pahSettingsEnabledKey } from '@ansible/automation-content-common';
import type { SettingsOwnerFactory } from '@ansible/portal-plugin-node';
import { gitBinding } from './git';
import { ociBinding } from './oci';
import { pahBinding } from './pah';

export const contentManagementSettingsOwner: SettingsOwnerFactory = ({
  config,
  environment,
  field,
}) => {
  const root = config.has('catalog.providers.content')
    ? 'catalog.providers.content'
    : 'catalog.providers.rhaap';
  const provider = `${root}.${environment}`;
  const isLocked = (path: string) => field([path]).locked;
  const git = gitBinding(config, provider, isLocked);
  const oci = ociBinding(config, isLocked);
  const sections = [git.setup, oci.setup];
  const admin = [git.admin, oci.admin];
  if (config.getOptionalBoolean(pahSettingsEnabledKey)) {
    const pah = pahBinding(config, root, environment, isLocked);
    sections.unshift(pah.setup);
    admin.push(pah.admin);
  }
  return {
    id: 'content-management',
    legacyKeys: ['pah', 'pahSyncEnabled', 'pahDefaultSchedule'],
    sections,
    admin,
  };
};
