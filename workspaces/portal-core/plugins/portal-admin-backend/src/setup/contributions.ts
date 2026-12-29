import { createHash } from 'node:crypto';
import type { Config } from '@backstage/config';
import {
  aapSetupSettings,
  aapTlsPaths,
  type AapSetupConnection,
} from '@ansible/aap-common';
import { pahSetupSettings } from '@ansible/automation-content-common';
import type {
  SetupSettingField,
  SetupSettingsForm,
  SetupSettingsSchema,
} from '@ansible/portal-extension-common';
import { settingsOwners } from '../settings/owners';
import { readSetupManifests } from '../settings/setupManifests';
import type { SettingsDocument } from '../settings/store';
import {
  defaultSchedule,
  hasScheduleEdit,
  InvalidSetupSettings,
  operatorLock,
  resolveSetupSchedule,
  scheduleValues,
} from '../settings/providerSetup';

export { InvalidSetupSettings } from '../settings/providerSetup';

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
) {
  const owners = settingsOwners(
    [{ context: 'configuration', data: config.get() }],
    environment,
  );
  const tlsPaths = aapTlsPaths(environment);
  const allowUnverified =
    localDev &&
    config.getOptionalBoolean(
      'ansible.portal.onboarding.allowUnverifiedAapTls',
    ) === true;
  const aap: SetupSettingsForm = {
    ...aapSetupSettings,
    values: {},
    locked: {},
  };
  for (const [field, configPath] of Object.entries(tlsPaths)) {
    const configured = config.getOptionalBoolean(configPath);
    aap.values[field] = configured ?? true;
    if (configured !== undefined || !allowUnverified) {
      aap.locked[field] =
        configured !== undefined
          ? operatorLock
          : 'Certificate verification is required by deployment policy';
    }
  }

  const pah: SetupSettingsForm = {
    ...pahSetupSettings,
    locked: {},
    values: {},
  };
  const operatorEnabled = config.getOptionalBoolean(owners.pahEnabledPath);
  pah.values.enabled = operatorEnabled ?? false;
  const schedulePath = owners.pahSchedulePath;
  Object.assign(pah.values, scheduleValues(config, schedulePath));
  if (owners.field([schedulePath]).locked) {
    pah.locked.frequency = operatorLock;
    pah.locked.timeout = operatorLock;
  }
  if (owners.field([owners.pahEnabledPath]).locked) {
    pah.locked.enabled = operatorLock;
  }
  if (owners.field([owners.repositoriesPath]).locked) {
    pah.locked.repositories = operatorLock;
  }
  pah.values.repositories =
    config.getOptionalConfigArray(owners.repositoriesPath)?.map(repo => ({
      name: repo.getString('name'),
      ...(repo.has('schedule') && scheduleValues(repo, 'schedule')),
    })) ?? [];

  const bindings = new Map(
    owners.providerBindings().map(binding => [binding.form.id, binding]),
  );
  const manifests = readSetupManifests(config);
  const otherForms = Array.from(manifests.values(), manifest => {
    if (
      manifest.id === aap.id ||
      manifest.id === pah.id ||
      bindings.has(manifest.id)
    ) {
      throw new Error('Duplicate Portal setup section.');
    }
    const deployed = asRecord(
      config.getOptionalConfig(manifest.path)?.get() ?? {},
    );
    const isLocked = owners.field([manifest.path]).locked;
    const values: Record<string, unknown> = {};
    const locked: Record<string, string> = {};
    for (const [field, spec] of Object.entries(manifest.schema.properties)) {
      if (isLocked) locked[field] = operatorLock;
      if (
        !manifest.secretFields?.includes(field) &&
        spec.type !== 'array' &&
        Object.hasOwn(deployed, field)
      ) {
        values[field] = deployed[field];
      }
    }
    const { id, title, category, schema, secretFields } = manifest;
    return { id, title, category, schema, secretFields, values, locked };
  });
  const forms = [...bindings.values()].map(binding => binding.form);
  const sections = [
    aap,
    ...forms.slice(0, 2),
    ...(owners.pahEnabled ? [pah] : []),
    ...forms.slice(2),
    ...otherForms,
  ];

  function resolveConnection(
    connection: Omit<AapSetupConnection, 'checkSSL' | 'oauthCheckSSL'>,
    input: Record<string, unknown>,
  ): AapSetupConnection {
    const connectionWithTls: AapSetupConnection = { ...connection };
    for (const field of ['checkSSL', 'oauthCheckSSL'] as const) {
      const supplied = input[field];
      if (
        supplied !== undefined &&
        (typeof supplied !== 'boolean' ||
          (aap.locked[field] && supplied !== aap.values[field]))
      ) {
        throw new InvalidSetupSettings(
          'The selected AAP certificate verification setting is controlled by deployment policy.',
        );
      }
      connectionWithTls[field] = (supplied ?? aap.values[field]) as boolean;
    }
    return connectionWithTls;
  }

  function validateDraft(input: unknown) {
    const draft = input === undefined ? {} : asRecord(input);
    const changes: Pick<
      SettingsDocument,
      'pah' | 'pahSyncEnabled' | 'pahDefaultSchedule' | 'setupContributions'
    > = {};
    for (const [id, submitted] of Object.entries(draft)) {
      const section = sections.find(
        form => form.id === id && form.id !== aap.id,
      );
      if (!section)
        throw new InvalidSetupSettings('This setup section is unavailable.');
      const values = asRecord(submitted);
      if (!Object.keys(values).length) continue;
      if (
        Object.keys(values).some(field =>
          Object.hasOwn(section.locked, field),
        ) ||
        !matchesSchema(section.schema, values)
      ) {
        throw new InvalidSetupSettings(
          `Check the editable fields in ${section.title}.`,
        );
      }
      if (id === pah.id) {
        const repositories = values.repositories as
          | Record<string, unknown>[]
          | undefined;
        const hasOperatorSchedule = config.has(schedulePath);
        const defaultPahSchedule = resolveSetupSchedule(
          values,
          defaultSchedule,
        );
        if (hasScheduleEdit(values))
          changes.pahDefaultSchedule = defaultPahSchedule;
        if (repositories !== undefined) {
          if (
            !repositories.every(
              repo =>
                typeof repo.name === 'string' &&
                /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(repo.name),
            ) ||
            new Set(repositories.map(repo => repo.name)).size !==
              repositories.length
          ) {
            throw new InvalidSetupSettings('Use unique PAH repository names.');
          }
          changes.pah = repositories.map(repo => {
            const name = String(repo.name);
            if (!hasScheduleEdit(repo)) return { name };
            if (repo.frequency === undefined || repo.timeout === undefined) {
              throw new InvalidSetupSettings(
                'Enter both fields for a PAH repository schedule override.',
              );
            }
            return { name, ...resolveSetupSchedule(repo, defaultPahSchedule) };
          });
          if (
            !hasOperatorSchedule &&
            changes.pah.some(repo => !('frequency' in repo))
          ) {
            changes.pahDefaultSchedule = defaultPahSchedule;
          }
        }
        if (typeof values.enabled === 'boolean')
          changes.pahSyncEnabled = values.enabled;
        const effective = changes.pah ?? pah.values.repositories;
        if (
          (changes.pahSyncEnabled ?? operatorEnabled) &&
          !(effective as unknown[]).length
        ) {
          throw new InvalidSetupSettings(
            'Add a PAH repository before enabling sync.',
          );
        }
      } else {
        const binding = bindings.get(id);
        binding?.project(values);
        (changes.setupContributions ??= {})[id] = {
          version: binding ? 1 : manifests.get(id)!.version,
          values,
        };
      }
    }
    return changes;
  }

  return { sections, resolveConnection, validateDraft };
}

export function connectionFingerprint(connection: AapSetupConnection) {
  return createHash('sha256')
    .update(JSON.stringify(connection))
    .digest('base64url');
}
