import type { SettingsContribution } from '@ansible/portal-extension-common';

export const pahSettingsEnabledKey = 'ansible.portal.settings.pah.enabled';

export const pahRepositorySettings: SettingsContribution = {
  id: 'automation-content.pah-repository',
  title: 'Private Automation Hub repositories',
  category: 'Content Management',
  getOperationId: 'automation-content.pah-repository.read',
  saveOperationId: 'automation-content.pah-repository.save',
  schema: {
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
  },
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
