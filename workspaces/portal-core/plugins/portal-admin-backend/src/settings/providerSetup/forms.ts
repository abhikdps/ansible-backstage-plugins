import type { Config } from '@backstage/config';
import type {
  SetupSettingField,
  SetupSettingsForm,
  SetupSettingsSection,
} from '@ansible/portal-extension-common';

export type Values = Record<string, unknown>;
export type IsLocked = (path: string) => boolean;
export type Patch = readonly [path: string, value: unknown];
export type SetupProviderBinding = {
  form: SetupSettingsForm;
  project: (values: Values) => Patch[];
};

export class InvalidSetupSettings extends Error {}

export const operatorLock = 'Set by deployment configuration';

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
