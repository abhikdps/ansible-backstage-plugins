import { ConfigReader, type Config } from '@backstage/config';
import { ConfigSources } from '@backstage/config-loader';
import type { SchedulerServiceTaskScheduleDefinition } from '@backstage/backend-plugin-api';
import {
  durationToMilliseconds,
  type JsonObject,
  type JsonValue,
} from '@backstage/types';
import {
  defaultSchedule,
  InvalidSetupSettings,
} from '@ansible/portal-plugin-node';
import type { Patch } from '@ansible/portal-plugin-node';
import type { LiveSchedule } from './store';

export async function readLiveOperatorConfig() {
  const stream = ConfigSources.default({ watch: false }).readConfigData();
  try {
    const { value } = await stream.next();
    return ConfigReader.fromConfigs(
      (value?.configs ?? []).filter(
        source =>
          !new ConfigReader(source.data).has(
            'ansible.portal.settings.projectedRevision',
          ),
      ),
    );
  } finally {
    await stream.return();
  }
}

export function toLiveSchedule(
  label: string,
  time?: SchedulerServiceTaskScheduleDefinition,
): LiveSchedule {
  if (!time)
    return {
      interval: defaultSchedule.frequency * 60000,
      timeout: defaultSchedule.timeout * 60000,
      delay: 0,
    };
  if (time.scope === 'local') {
    throw new InvalidSetupSettings(
      `Live ${label} requires global scheduler scope.`,
    );
  }
  const milliseconds = (value: typeof time.timeout) =>
    'toMillis' in value ? value.toMillis() : durationToMilliseconds(value);
  return {
    interval:
      'trigger' in time.frequency || 'cron' in time.frequency
        ? null
        : milliseconds(time.frequency),
    ...('cron' in time.frequency && { cron: time.frequency.cron }),
    timeout: milliseconds(time.timeout),
    delay: time.initialDelay ? milliseconds(time.initialDelay) : 0,
  };
}

export function projectLiveSettings(
  operator: Config,
  patches: readonly Patch[],
) {
  const roots: JsonObject = {};
  for (const [path, value] of patches) {
    if (operator.has(path)) continue;
    const keys = path.split('.');
    const leaf = keys.pop()!;
    let parent = roots;
    for (const key of keys) parent = (parent[key] ??= {}) as JsonObject;
    parent[leaf] = value as JsonValue;
  }
  return roots;
}
