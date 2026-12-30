import type { ComponentType } from 'react';
import {
  createExtensionBlueprint,
  createExtensionDataRef,
} from '@backstage/frontend-plugin-api';
import type {
  AdminSettingsState,
  SettingsContribution,
} from '@ansible/portal-extension-common';
import { PORTAL_CONTRIBUTIONS_ATTACHMENT } from './contributions';

export interface AdminSettingsEditorProps {
  state: AdminSettingsState;
  /** Returns false when no save has happened, including while confirmation is pending. */
  save(patch: Record<string, unknown>): Promise<void | false>;
}

export interface AdminSettingsParams {
  settings: SettingsContribution;
  enabledByConfig?: string;
  /** Fallback when the optional configuration flag is absent. */
  enabledByDefault?: boolean;
  loadEditor?: () => Promise<ComponentType<AdminSettingsEditorProps>>;
}

export type AdminSettingsDescriptor = AdminSettingsParams & {
  ownerPlugin: string;
};

export const adminSettingsDataRef =
  createExtensionDataRef<AdminSettingsDescriptor>().with({
    id: 'ansible.portal.admin-settings.v1',
  });

/** Experimental host-wide settings section scoped to its native plugin owner. */
export const AdminSettingsBlueprint = createExtensionBlueprint({
  kind: 'admin-settings',
  attachTo: { id: PORTAL_CONTRIBUTIONS_ATTACHMENT, input: 'adminSettings' },
  output: [adminSettingsDataRef],
  factory(params: AdminSettingsParams, { node }) {
    return [
      adminSettingsDataRef({ ...params, ownerPlugin: node.spec.plugin.id }),
    ];
  },
});
