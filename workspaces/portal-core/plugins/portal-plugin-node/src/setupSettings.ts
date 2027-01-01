import type { Config } from '@backstage/config';
import type {
  AdminSettingsApply,
  AdminSettingsLive,
  AdminSettingsState,
  SettingsContribution,
  SetupActionResult,
  SetupSettingField,
  SetupSettingsForm,
  SetupSettingsSection,
  SetupSettingsSchema,
} from '@ansible/portal-extension-common';

export type Values = Record<string, unknown>;
export type IsLocked = (path: string) => boolean;
export type Patch = readonly [path: string, value: unknown];
export type SetupProviderBinding = {
  form: SetupSettingsForm;
  version?: number;
  /** Project saved values at startup and keep the section outside first-boot setup. */
  adminOnly?: boolean;
  paths: readonly string[];
  /** Public config consumed during the frontend build. Bare paths allow booleans and numbers. */
  frontendPaths?: readonly (string | { path: string; type: 'https-url' })[];
  /** Other draft sections owned by this contributor that this section may read. */
  dependencies?: readonly string[];
  storage?: {
    read(revision: SettingsRevision): Values | undefined;
    write(values: Values): Values;
  };
  validate?: (values: Values) => void;
  prepare?: (
    values: Values,
    context: SetupDraftContext,
  ) => Values | Promise<Values>;
  action?: (
    values: Values,
    context: SetupDraftContext,
  ) => Promise<SetupActionResult>;
  project: (values: Values) => Patch[];
};

export class InvalidSetupSettings extends Error {
  constructor(
    message: string,
    readonly status: 400 | 422 = 400,
  ) {
    super(message);
  }
}

export const operatorLock = 'Set by deployment configuration';

/** Parse a public HTTPS link without credentials, a query, or a fragment. */
export function parsePublicHttpsUrl(value: unknown): URL | undefined {
  if (
    typeof value !== 'string' ||
    !/^https:\/\/[^/\s\\?#@]+(?:\/[^\s\\?#]*)?$/i.test(value) ||
    !URL.canParse(value)
  )
    return undefined;
  return new URL(value);
}

export function formFor(
  section: SetupSettingsSection,
  fields: Record<string, string>,
  values: Values,
  isLocked: IsLocked,
): SetupSettingsForm {
  return {
    ...section,
    values,
    locked: Object.fromEntries(
      Object.entries(fields)
        .filter(([, path]) => isLocked(path))
        .map(([name]) => [name, operatorLock]),
    ),
  };
}

type ScheduleEdit = { frequency: number; timeout: number };
export const defaultSchedule: ScheduleEdit = { frequency: 60, timeout: 10 };

export function scheduleValues(
  config: Config,
  path: string,
  fallback = defaultSchedule,
) {
  if (!config.has(path)) return fallback;
  return {
    frequency: getScheduleMinutes(config, `${path}.frequency`),
    timeout: getScheduleMinutes(config, `${path}.timeout`),
  };
}

export function getScheduleMinutes(config: Config, path: string) {
  const value = config.getOptional(path);
  return value &&
    typeof value === 'object' &&
    'minutes' in value &&
    Object.keys(value).length === 1 &&
    typeof value.minutes === 'number'
    ? value.minutes
    : undefined;
}

export function projectSchedule({ frequency, timeout }: ScheduleEdit) {
  return { frequency: { minutes: frequency }, timeout: { minutes: timeout } };
}

export function hasScheduleEdit(values: Values) {
  return values.frequency !== undefined || values.timeout !== undefined;
}

export function resolveSetupSchedule(values: Values, fallback: ScheduleEdit) {
  const frequency = Number(values.frequency ?? fallback.frequency);
  const timeout = Number(values.timeout ?? fallback.timeout);
  if (
    !Number.isSafeInteger(frequency) ||
    !Number.isSafeInteger(timeout) ||
    frequency < 1 ||
    frequency > 525600 ||
    timeout < 1 ||
    timeout > frequency
  ) {
    throw new InvalidSetupSettings(
      'Set a positive sync interval and a timeout no greater than the interval.',
    );
  }
  return { frequency, timeout };
}

export function commaList(value: unknown): string[] {
  return typeof value === 'string'
    ? [
        ...new Set(
          value
            .split(',')
            .map(item => item.trim())
            .filter(Boolean),
        ),
      ]
    : [];
}

export function asCsv(value: string[] | undefined) {
  return value?.join(', ');
}

export function scheduleFields(path: string) {
  return { frequency: path, timeout: path };
}

function withChoices(
  field: SetupSettingField,
  options: { value: string; label: string }[],
) {
  if (field.type === 'array') throw new Error('Expected a choice field.');
  return { ...field, options };
}

export function withRowChoices(
  section: SetupSettingsSection,
  list: string,
  name: string,
  options: { value: string; label: string }[],
): SetupSettingsSection {
  const { schema } = section;
  const field = schema.properties[list];
  if (field.type !== 'array') throw new Error('Expected a list field.');
  return {
    ...section,
    schema: {
      ...schema,
      properties: {
        ...schema.properties,
        [list]: {
          ...field,
          items: {
            ...field.items,
            properties: {
              ...field.items.properties,
              [name]: withChoices(field.items.properties[name], options),
            },
          },
        },
      },
    },
  };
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
        value.every(
          entry =>
            entry &&
            typeof entry === 'object' &&
            !Array.isArray(entry) &&
            matchesSetupSchema(field.items, entry),
        )
      );
    default:
      return false;
  }
}

export function matchesSetupSchema(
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

export type SettingsRevision = Record<string, unknown> & {
  version: 2;
  setupContributions?: Record<string, { version: number; values: Values }>;
};

export interface SettingsOwnerContext {
  config: Config;
  environment: string;
  localDev: boolean;
  field(paths: string[]): AdminSettingsState['fields'][string];
}

export type SetupDraft = Record<string, Values>;

export interface SetupDraftContext {
  draft: SetupDraft;
  session: string;
}

export interface SettingsAdminBinding {
  settings: SettingsContribution;
  live?: LiveSettingsBinding;
  /** Explicit server-side opt-in to the versioned settings API. */
  headless?: {
    version?: number;
    fields: readonly string[];
    secretFields?: readonly string[];
    /** Independently clearable fields backed by the versioned section record. */
    clearFields?: readonly string[];
    /** Convert a custom editor's display model into its writable fields. */
    readValues?: (values: Values) => Values;
  };
  read(
    context: SettingsAdminContext,
  ): Pick<AdminSettingsState, 'values' | 'fields'>;
  update(context: SettingsAdminContext, patch: Values): SettingsRevision;
  /** Validate an effective change on both manual and automatic activation paths. */
  validateChange?: (
    context: SettingsAdminContext,
    updated: SettingsRevision,
    patch: Values,
  ) => Promise<void>;
  automaticRestart?: (
    context: SettingsAdminContext,
    updated: SettingsRevision,
    patch: Values,
  ) => Promise<AdminSettingsApply>;
}

/** Connect a settings section to a trusted plugin's durable runtime store. */
export interface LiveSettingsBinding {
  pluginId: string;
  path: string;
  /** Read and write only this owner's fields. The startup document stays private. */
  readDocument(values: Values): SettingsRevision;
  writeDocument(document: SettingsRevision): Values;
}

export interface LiveSettingsSnapshot {
  values: Values;
  live: AdminSettingsLive;
}

export interface SettingsAdminContext {
  effective(revision: SettingsRevision): Config;
  document: SettingsRevision;
  field(paths: string[]): AdminSettingsState['fields'][string];
}

export interface SettingsOwner {
  id: string;
  legacyKeys?: readonly string[];
  sections: SetupProviderBinding[];
  admin?: SettingsAdminBinding[];
}

export type SettingsOwnerFactory = (
  context: SettingsOwnerContext,
) => SettingsOwner | undefined;

/** Bind a single restart-only boolean to its startup config path. */
export function booleanStartupSetting({
  settings,
  name,
  path,
  defaultValue,
  frontend = false,
}: {
  settings: SettingsContribution & Pick<SetupSettingsSection, 'schema'>;
  name: string;
  path: string;
  defaultValue: boolean;
  frontend?: boolean;
}): { setup: SetupProviderBinding; admin: SettingsAdminBinding } {
  function value(config: Config) {
    return config.getOptionalBoolean(path);
  }

  return {
    setup: {
      form: { ...settings, locked: {}, values: {} },
      adminOnly: true,
      paths: [path],
      frontendPaths: frontend ? [path] : undefined,
      project: values => {
        if (typeof values[name] !== 'boolean') {
          throw new InvalidSetupSettings('This setting requires a boolean.');
        }
        return [[path, values[name]]];
      },
    },
    admin: {
      settings,
      headless: { fields: [name], clearFields: [name] },
      read({ document, effective, field }) {
        const source = field([path]);
        const current = value(effective(document));
        return {
          values: { [name]: current ?? defaultValue },
          fields: {
            [name]: source.locked
              ? { ...source, reason: operatorLock }
              : {
                  ...source,
                  source: current === undefined ? 'default' : source.source,
                },
          },
        };
      },
      update({ document, effective, field }, patch) {
        if (field([path]).locked) throw new InvalidSetupSettings(operatorLock);
        if (
          Object.keys(patch).length !== 1 ||
          typeof patch[name] !== 'boolean'
        ) {
          throw new InvalidSetupSettings('This setting requires a boolean.');
        }
        if (patch[name] === (value(effective(document)) ?? defaultValue)) {
          return document;
        }
        return {
          ...document,
          setupContributions: {
            ...document.setupContributions,
            [settings.id]: { version: 1, values: { [name]: patch[name] } },
          },
        };
      },
    },
  };
}

export interface SetupProfile {
  requiredSections: readonly string[];
  /** Owner endpoint reporting whether the running sign-in configuration is verified. */
  signInStatus?: { pluginId: string; path: string };
  configurationState(config: Config): 'empty' | 'partial' | 'complete';
  permitsRemoteSetup(config: Config): boolean;
  // Compatibility for the product's original, unversioned settings and setup clients.
  decodeLegacy?(payload: Values): Values;
  legacySetup?(
    body: Values,
    mode: 'validate' | 'discover' | 'apply',
  ): SetupDraft;
  legacyDiscovery?(result: SetupActionResult): unknown;
  legacyActionSection?: string;
}

export interface PortalSettingsRegistration {
  owners: readonly SettingsOwnerFactory[];
  profile?: SetupProfile;
}
