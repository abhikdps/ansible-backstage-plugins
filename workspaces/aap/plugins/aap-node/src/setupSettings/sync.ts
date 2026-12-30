import type { Config } from '@backstage/config';
import {
  aapIdentitySetupSettings,
  aapTemplatesSetupSettings,
} from '@ansible/aap-common';
import {
  asCsv,
  commaList,
  defaultSchedule,
  formFor,
  hasScheduleEdit,
  projectSchedule,
  resolveSetupSchedule,
  scheduleFields,
  scheduleValues,
  type IsLocked,
  type Patch,
  type SetupProviderBinding,
} from '@ansible/portal-plugin-node';

export function aapSyncBinding(
  config: Config,
  root: string,
  isLocked: IsLocked,
  kind: 'orgsUsersTeams' | 'jobTemplates',
): SetupProviderBinding {
  const path = `${root}.sync.${kind}`;
  const schedulePath = `${path}.schedule`;
  const enabledPath = `${path}.enabled`;
  const templateFields = ['labels', 'excludeLabels', 'surveyEnabled'] as const;
  const identity = kind === 'orgsUsersTeams';
  const enabled =
    config.getOptionalBoolean(enabledPath) ?? config.has(schedulePath);
  const fields = {
    enabled: enabledPath,
    ...scheduleFields(schedulePath),
    ...(!identity &&
      Object.fromEntries(templateFields.map(key => [key, `${path}.${key}`]))),
  };
  const survey = config.getOptionalBoolean(`${path}.surveyEnabled`);
  let surveyFilter = 'all';
  if (survey !== undefined) surveyFilter = survey ? 'with' : 'without';
  const form = formFor(
    identity ? aapIdentitySetupSettings : aapTemplatesSetupSettings,
    fields,
    {
      enabled,
      ...scheduleValues(config, schedulePath),
      ...(!identity && {
        labels: asCsv(config.getOptionalStringArray(`${path}.labels`)),
        excludeLabels: asCsv(
          config.getOptionalStringArray(`${path}.excludeLabels`),
        ),
        surveyEnabled: surveyFilter,
      }),
    },
    isLocked,
  );
  return {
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
}
