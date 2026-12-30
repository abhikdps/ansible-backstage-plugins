import type {
  SettingsContribution,
  SetupSettingsSchema,
  SetupSettingsSection,
} from '@ansible/portal-extension-common';
import { setupScheduleFields } from '@ansible/portal-extension-common';

export const pahSettingsEnabledKey = 'ansible.portal.settings.pah.enabled';

const pahSection = {
  id: 'automation-content.pah-repository',
  title: 'Private Automation Hub repositories',
  category: 'Sync Settings',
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
