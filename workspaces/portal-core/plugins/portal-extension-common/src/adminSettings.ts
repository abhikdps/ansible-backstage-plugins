import { createPermission } from '@backstage/plugin-permission-common';

export const portalSettingsReadPermission = createPermission({
  name: 'portal.settings.read',
  attributes: { action: 'read' },
});

export const portalSettingsUpdatePermission = createPermission({
  name: 'portal.settings.update',
  attributes: { action: 'update' },
});

export interface AdminSettingsState {
  revision: string;
  pendingRestart: boolean;
  canEdit: boolean;
  values: Record<string, unknown>;
  fields: Record<
    string,
    {
      source: 'file' | 'environment' | 'database' | 'default';
      locked: boolean;
      secretPresent?: boolean;
    }
  >;
}

export interface AdminSettingsSaved {
  revision: string;
  pendingRestart: true;
}
