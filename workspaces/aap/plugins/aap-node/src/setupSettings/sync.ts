import type { Config } from '@backstage/config';
import {
  aapIdentitySetupSettings,
  aapIdentitySyncSettings,
  aapTemplatesSetupSettings,
  aapTemplateSyncSettings,
} from '@ansible/aap-common';
import {
  asCsv,
  commaList,
  defaultSchedule,
  formFor,
  hasScheduleEdit,
  InvalidSetupSettings,
  matchesSetupSchema,
  projectSchedule,
  resolveSetupSchedule,
  scheduleFields,
  scheduleValues,
  type IsLocked,
  type Patch,
  type SetupProviderBinding,
  type SettingsAdminBinding,
} from '@ansible/portal-plugin-node';
import { resolveActiveOrganizations } from '../AAPClient/utils/config';

export function aapSyncBinding(
  config: Config,
  root: string,
  isLocked: IsLocked,
  kind: 'orgsUsersTeams' | 'jobTemplates',
) {
  const path = `${root}.sync.${kind}`;
  const schedulePath = `${path}.schedule`;
  const enabledPath = `${path}.enabled`;
  const templateFields = ['labels', 'excludeLabels', 'surveyEnabled'] as const;
  const identity = kind === 'orgsUsersTeams';
  const readEnabled = (source: Config) =>
    source.getOptionalBoolean(enabledPath) ?? source.has(schedulePath);
  const enabled = readEnabled(config);
  const fields = {
    enabled: enabledPath,
    ...scheduleFields(schedulePath),
    ...(!identity &&
      Object.fromEntries(templateFields.map(key => [key, `${path}.${key}`]))),
  };
  const setupSettings = identity
    ? aapIdentitySetupSettings
    : aapTemplatesSetupSettings;
  const settings = identity ? aapIdentitySyncSettings : aapTemplateSyncSettings;
  function readValues(source: Config) {
    const survey = source.getOptionalBoolean(`${path}.surveyEnabled`);
    let surveyFilter = 'all';
    if (survey !== undefined) surveyFilter = survey ? 'with' : 'without';
    return {
      enabled: readEnabled(source),
      ...scheduleValues(source, schedulePath),
      ...(!identity && {
        labels: asCsv(source.getOptionalStringArray(`${path}.labels`)) ?? '',
        excludeLabels:
          asCsv(source.getOptionalStringArray(`${path}.excludeLabels`)) ?? '',
        surveyEnabled: surveyFilter,
      }),
    };
  }

  const form = formFor(setupSettings, fields, readValues(config), isLocked);
  const setup: SetupProviderBinding = {
    form: { ...form, defaultExpanded: identity },
    paths: [path],
    project(values) {
      const result: Patch[] = [];
      const nextEnabled = values.enabled ?? enabled;
      // Creating a sync block also needs an enable flag, even when the
      // operator only set filters or a schedule.
      if (!isLocked(enabledPath)) result.push([enabledPath, nextEnabled]);
      if (
        !isLocked(schedulePath) &&
        (hasScheduleEdit(values) || (nextEnabled && !config.has(schedulePath)))
      ) {
        result.push([
          schedulePath,
          projectSchedule(resolveSetupSchedule(values, defaultSchedule)),
        ]);
      }
      if (!identity) {
        for (const key of ['labels', 'excludeLabels'] as const) {
          if (key in values)
            result.push([`${path}.${key}`, commaList(values[key])]);
        }
        if (
          values.surveyEnabled === 'with' ||
          values.surveyEnabled === 'without'
        ) {
          result.push([
            `${path}.surveyEnabled`,
            values.surveyEnabled === 'with',
          ]);
        }
      }
      return result;
    },
  };

  const identityFields = {
    organizations: `${root}.orgs`,
    identityMode: `${root}.multiOrgEnabled`,
  };
  const viewFields = identity ? { ...fields, ...identityFields } : fields;
  const admin: SettingsAdminBinding = {
    settings,
    headless: {
      fields: identity ? ['frequency', 'timeout'] : Object.keys(fields),
    },
    read({ document, effective, field }) {
      const stored = document.setupContributions?.[settings.id];
      const incompatible = stored && stored.version !== 1;
      const sourceConfig = effective(document);
      const identityConfig = sourceConfig.getOptionalConfig(root);
      return {
        values: {
          ...readValues(sourceConfig),
          ...(identity && {
            organizations: identityConfig
              ? resolveActiveOrganizations(identityConfig).join(', ')
              : 'default',
            identityMode: identityConfig?.getOptionalBoolean('multiOrgEnabled')
              ? 'Multi-organization'
              : 'Single organization',
          }),
        },
        fields: Object.fromEntries(
          Object.entries(viewFields).map(([name, configPath]) => {
            const source = field([configPath]);
            const reason =
              (incompatible &&
                'This setting was saved with an unsupported version.') ||
              (identity &&
                (name === 'enabled' || Object.hasOwn(identityFields, name)) &&
                'Managed by the AAP identity configuration.') ||
              form.locked[name];
            const options = form.schema.properties[name];
            return [
              name,
              {
                ...source,
                source:
                  source.locked || sourceConfig.has(configPath)
                    ? source.source
                    : 'default',
                locked: source.locked || Boolean(reason),
                reason,
                options:
                  options?.type === 'string' ? options.options : undefined,
              },
            ];
          }),
        ),
      };
    },
    update({ document, field }, patch) {
      const stored = document.setupContributions?.[settings.id];
      if (stored && stored.version !== 1)
        throw new InvalidSetupSettings(
          'This setting was saved with an unsupported version.',
        );
      if (
        Object.keys(patch).some(
          name =>
            !Object.hasOwn(fields, name) ||
            (identity && name === 'enabled') ||
            field([fields[name as keyof typeof fields]]).locked,
        )
      )
        throw new InvalidSetupSettings(
          'Check the editable AAP synchronization settings.',
        );

      const values = { ...stored?.values, ...patch };
      const editable = Object.fromEntries(
        Object.entries(values).filter(([name]) => !form.locked[name]),
      );
      if (!matchesSetupSchema(form.schema, editable))
        throw new InvalidSetupSettings(
          'Check the schedule, labels, and survey filter.',
        );
      setup.project(editable);

      return {
        ...document,
        setupContributions: {
          ...document.setupContributions,
          [settings.id]: { version: 1, values },
        },
      };
    },
  };

  return { setup, admin };
}
