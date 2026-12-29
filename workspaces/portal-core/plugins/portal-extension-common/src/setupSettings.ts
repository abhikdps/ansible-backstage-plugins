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
    }
  | {
      type: 'array';
      title: string;
      items: SetupSettingsSchema;
      maxItems?: number;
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
}
