import {
  InvalidSetupSettings,
  matchesSetupSchema,
  type SettingsAdminBinding,
  type SetupProviderBinding,
  type Values,
} from '@ansible/portal-plugin-node';

const incompatible = 'This setting was saved by a newer version.';

export function discoveryAdminSettings(
  settings: SettingsAdminBinding['settings'],
  binding: SetupProviderBinding,
  configPaths: Record<string, string>,
  choices: Record<string, readonly { value: string; label: string }[]>,
): SettingsAdminBinding {
  const { form } = binding;
  const version = binding.version ?? 1;
  return {
    settings,
    headless: { version, fields: Object.keys(configPaths) },
    read({ document, field }) {
      const saved = document.setupContributions?.[settings.id];
      const supported = !saved || saved.version === version;
      const fields: ReturnType<SettingsAdminBinding['read']>['fields'] = {};
      const values: Values = {};
      for (const [key, path] of Object.entries(configPaths)) {
        const source = field([path]);
        const reason = !supported ? incompatible : form.locked[key];
        const stored =
          supported && !source.locked ? saved?.values[key] : undefined;
        values[key] = stored ?? form.values[key];
        fields[key] = {
          source: source.locked ? source.source : 'default',
          locked: Boolean(reason) || source.locked,
          reason,
          options: choices[key],
        };
        if (!source.locked && stored !== undefined)
          fields[key].source = 'database';
      }
      return { fields, values };
    },
    update({ document, field }, patch) {
      const saved = document.setupContributions?.[settings.id];
      if (saved && saved.version !== version)
        throw new InvalidSetupSettings(incompatible);
      const locked = (name: string) =>
        Boolean(form.locked[name]) || field([configPaths[name]]).locked;
      if (
        Object.keys(patch).some(
          key => !Object.hasOwn(configPaths, key) || locked(key),
        )
      ) {
        throw new InvalidSetupSettings(
          'Check the editable discovery settings.',
        );
      }

      const values = { ...saved?.values, ...patch };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null && form.schema.properties[key].type === 'integer') {
          delete values[key];
        }
      }
      const editable = Object.fromEntries(
        Object.entries(values).filter(
          ([key]) => Object.hasOwn(configPaths, key) && !locked(key),
        ),
      );
      if (!matchesSetupSchema(form.schema, editable)) {
        throw new InvalidSetupSettings(
          'Check the required fields, approved selections, and numeric limits.',
        );
      }
      binding.project(editable);

      return {
        ...document,
        setupContributions: {
          ...document.setupContributions,
          [settings.id]: { version, values },
        },
      };
    },
  };
}
