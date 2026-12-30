import type { SettingsContribution } from './manifest';

export type SetupSettingField =
  | {
      type: 'string' | 'integer' | 'boolean';
      title: string;
      minLength?: number;
      maxLength?: number;
      pattern?: string;
      minimum?: number;
      maximum?: number;
      format?: 'uri';
      description?: string;
      options?: readonly { value: string; label: string }[];
    }
  | {
      type: 'array';
      title: string;
      items: SetupSettingsSchema;
      maxItems?: number;
      addLabel?: string;
      itemLabel?: string;
      description?: string;
    };

export interface SetupSettingsSchema {
  type: 'object';
  properties: Record<string, SetupSettingField>;
  required?: string[];
}

export interface SetupSettingsSection
  extends Pick<SettingsContribution, 'id' | 'title' | 'category'> {
  schema: SetupSettingsSchema;
  secretFields?: readonly string[];
}

/** Install-time declaration from a plugin with bootstrap-safe configuration. */
export interface SetupSettingsManifest extends SetupSettingsSection {
  owner: string;
  version: 1;
  enabled?: boolean;
  /** Own a single object below the plugin's dedicated settings namespace. */
  configKey: string;
}

export interface SetupSettingsForm extends SetupSettingsSection {
  values: Record<string, unknown>;
  locked: Record<string, string>;
  description?: string;
  step?: { navigationLabel: string };
  details?: {
    title: string;
    fields: readonly string[];
    note?: string;
    value?: string;
  };
  action?: { label: string; provides: string };
  selection?: {
    label: string;
    emptyMessage: string;
    unavailableMessage: string;
  };
  defaultExpanded?: boolean;
}

export interface SetupActionResult {
  options: { value: string; label: string }[];
  selected: string[];
  single: boolean;
  locked: boolean;
  requiredCount?: number;
  maxItems?: number;
}

export function setupScheduleFields(label: string) {
  return {
    frequency: {
      type: 'integer',
      title: `${label} interval (minutes)`,
      minimum: 1,
      maximum: 525600,
    },
    timeout: {
      type: 'integer',
      title: `${label} timeout (minutes)`,
      minimum: 1,
      maximum: 525600,
    },
  } as const;
}
