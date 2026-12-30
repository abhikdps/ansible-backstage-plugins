import type { Config } from '@backstage/config';
import type {
  SetupSettingField,
  SetupSettingsSchema,
} from '@ansible/portal-extension-common';
import {
  InvalidSetupSettings,
  type PortalSettingsRegistration,
  type SettingsRevision,
  type SetupDraft,
} from '@ansible/portal-plugin-node';
import { settingsOwners } from '../settings/owners';

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidSetupSettings('Expected a settings object.');
  }
  return value as Record<string, unknown>;
}

function isValid(field: SetupSettingField, value: unknown): boolean {
  switch (field.type) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return (
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= (field.minimum ?? Number.MIN_SAFE_INTEGER) &&
        value <= (field.maximum ?? Number.MAX_SAFE_INTEGER)
      );
    case 'string':
      return (
        typeof value === 'string' &&
        value.length >= (field.minLength ?? 0) &&
        value.length <= (field.maxLength ?? 2048) &&
        (!field.options ||
          field.options.some(option => option.value === value)) &&
        (!field.pattern || new RegExp(field.pattern).test(value))
      );
    case 'array':
      return (
        Array.isArray(value) &&
        value.length <= (field.maxItems ?? 30) &&
        value.every(entry => matchesSchema(field.items, asRecord(entry)))
      );
    default:
      return false;
  }
}

function matchesSchema(
  schema: SetupSettingsSchema,
  values: Record<string, unknown>,
) {
  return (
    schema.type === 'object' &&
    (schema.required ?? []).every(key => Object.hasOwn(values, key)) &&
    Object.entries(values).every(
      ([key, value]) =>
        Object.hasOwn(schema.properties, key) &&
        isValid(schema.properties[key], value),
    )
  );
}

export function setupForms(
  config: Config,
  environment: string,
  localDev: boolean,
  registration: PortalSettingsRegistration,
) {
  const owners = settingsOwners(
    [{ context: 'configuration', data: config.get() }],
    environment,
    registration,
    localDev,
  );
  const sections = [...owners.sections.values()].map(({ form }) => {
    const values = Object.fromEntries(
      Object.entries(form.values).filter(
        ([key]) => !form.secretFields?.includes(key),
      ),
    );
    return { ...form, values };
  });

  function sectionDraft(section: string, draft: SetupDraft) {
    const binding = owners.sections.get(section)!;
    const permitted = new Set([section, ...(binding.dependencies ?? [])]);
    return Object.fromEntries(
      Object.entries(draft).filter(([id]) => permitted.has(id)),
    );
  }

  function validateDraft(
    input: unknown,
    required = false,
    legacy = false,
  ): SetupDraft {
    const draft = input === undefined ? {} : asRecord(input);
    const result: SetupDraft = {};
    for (const [id, submitted] of Object.entries(draft)) {
      const binding = owners.sections.get(id);
      if (!binding)
        throw new InvalidSetupSettings('This setup section is unavailable.');
      const { form } = binding;
      const values = asRecord(submitted);
      if (form.selection) {
        const selected = values.selected;
        if (
          Object.keys(values).length !== 1 ||
          !Array.isArray(selected) ||
          selected.length > 100 ||
          selected.some(
            value => typeof value !== 'string' || value.length > 128,
          )
        ) {
          throw new InvalidSetupSettings(
            `Check the selection in ${form.title}.`,
          );
        }
      } else if (
        Object.keys(values).some(
          field =>
            Object.hasOwn(form.locked, field) &&
            !(
              legacy &&
              id === registration.profile?.legacyActionSection &&
              values[field] === form.values[field]
            ),
        ) ||
        !matchesSchema(form.schema, values)
      ) {
        throw new InvalidSetupSettings(
          `Check the editable fields in ${form.title}.`,
        );
      }
      if (!Object.keys(values).length) continue;
      binding.validate?.(values);
      if (!binding.storage) owners.validateProjection(binding, values);
      result[id] = values;
    }
    if (required) {
      for (const id of registration.profile?.requiredSections ?? []) {
        if (!owners.sections.has(id))
          throw new InvalidSetupSettings(
            'A required setup contribution is unavailable.',
          );
        if (!Object.hasOwn(result, id))
          throw new InvalidSetupSettings(
            `Complete ${owners.sections.get(id)!.form.title}.`,
          );
      }
    }
    return result;
  }

  async function prepare(draft: SetupDraft, session: string) {
    let document: SettingsRevision = { version: 2 };
    for (const [id, values] of Object.entries(draft)) {
      const binding = owners.sections.get(id)!;
      const prepared = binding.prepare
        ? await binding.prepare(values, {
            session,
            draft: sectionDraft(id, draft),
          })
        : values;
      document = owners.saveSection(document, binding, prepared);
    }
    return document;
  }

  async function action(
    section: string,
    input: unknown,
    session: string,
    legacy = false,
  ) {
    const draft = validateDraft(input, false, legacy);
    const binding = owners.sections.get(section);
    if (!binding?.action || !Object.hasOwn(draft, section)) {
      throw new InvalidSetupSettings('This setup action is unavailable.');
    }
    const result = await binding.action(draft[section], {
      draft: sectionDraft(section, draft),
      session,
    });
    return legacy
      ? (registration.profile?.legacyDiscovery?.(result) ?? result)
      : result;
  }

  return { sections, validateDraft, prepare, action };
}
