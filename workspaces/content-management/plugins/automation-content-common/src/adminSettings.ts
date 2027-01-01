import type {
  SettingsContribution,
  SetupSettingsSchema,
  SetupSettingsSection,
} from '@ansible/portal-extension-common';
import { setupScheduleFields } from '@ansible/portal-extension-common';

export const liveOciManualRefreshPath =
  '/internal/live-settings/oci-manual-refresh';
export const ociManualRefreshPath = 'automationContent.manualSync.enabled';
export const ociManualRefreshDefault = true;

export const ociManualRefreshSettings = {
  id: 'automation-content.oci-manual-refresh',
  title: 'OCI manual refresh',
  category: 'Sync Settings',
  getOperationId: 'automation-content.oci-manual-refresh.read',
  saveOperationId: 'automation-content.oci-manual-refresh.save',
  schema: {
    type: 'object',
    properties: {
      enabled: {
        type: 'boolean',
        title: 'Allow manual registry refresh',
        description:
          'Allow users with refresh permission to request a scan. Scheduled scans continue either way.',
      },
    },
  },
  uiSchema: { enabled: { 'ui:widget': 'BooleanSwitch' } },
} satisfies SettingsContribution & Pick<SetupSettingsSection, 'schema'>;

const pahSection = {
  id: 'automation-content.pah-repository',
  title: 'Private Automation Hub repositories',
  category: 'Content Management',
};

const repositorySchema: SetupSettingsSchema = {
  type: 'object',
  required: ['name', 'frequency', 'timeout'],
  properties: {
    name: { type: 'string', title: 'Repository name' },
    frequency: {
      type: 'integer',
      minimum: 1,
      title: 'Sync interval (minutes)',
    },
    timeout: { type: 'integer', minimum: 1, title: 'Timeout (minutes)' },
  },
};

export const pahSetupSettings: SetupSettingsSection = {
  ...pahSection,
  schema: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean', title: 'Enable PAH collection sync' },
      ...setupScheduleFields('Default repository sync'),
      repositories: {
        type: 'array',
        title: 'Repositories',
        items: {
          ...repositorySchema,
          required: ['name'],
          properties: {
            name: repositorySchema.properties.name,
            ...setupScheduleFields('Repository override'),
          },
        },
        addLabel: 'Add repository',
        itemLabel: 'Repository',
        description:
          'Leave the override empty to use the default repository schedule.',
        maxItems: 30,
      },
    },
  },
};

export const pahRepositorySettings: SettingsContribution = {
  ...pahSection,
  getOperationId: 'automation-content.pah-repository.read',
  saveOperationId: 'automation-content.pah-repository.save',
  schema: { ...pahSetupSettings.schema },
};

export interface PahScheduleEdit {
  name: string;
  frequency: number;
  timeout: number;
}

export function validPahSchedule(
  edit: Record<string, unknown>,
): edit is Record<string, unknown> & PahScheduleEdit {
  return (
    Object.keys(edit).length === 3 &&
    typeof edit.name === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(edit.name) &&
    typeof edit.frequency === 'number' &&
    Number.isSafeInteger(edit.frequency) &&
    edit.frequency > 0 &&
    edit.frequency <= 525600 &&
    typeof edit.timeout === 'number' &&
    Number.isSafeInteger(edit.timeout) &&
    edit.timeout > 0 &&
    edit.timeout <= edit.frequency
  );
}

export function pahRepositoryPath(root: string, provider: string) {
  return `${root}.${provider}.sync.pahCollections.repositories`;
}
