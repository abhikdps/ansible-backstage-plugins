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
  supportsApplyPreview?: boolean;
  restart?: AdminSettingsRestart;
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

export type AdminSettingsRestart = {
  revision: string;
  state:
    | 'queued'
    | 'starting'
    | 'restoring'
    | 'applied'
    | 'rolled-back'
    | 'failed';
};

export type AdminSettingsApply =
  | { mode: 'none' | 'live' | 'manual-restart' }
  | { mode: 'automatic-restart'; requiresSignIn?: boolean };

export interface AdminSettingsSaved {
  revision: string;
  pendingRestart: boolean;
  restart?: AdminSettingsRestart;
}
