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
  type Values,
} from '@ansible/portal-plugin-node';
import {
  CATALOG_PROVIDERS_CONTENT,
  CATALOG_PROVIDERS_RHAAP,
  runWithCatalogProvidersConfigRoot,
} from '../catalogProviderConfig';
import { pahBinding } from '../setupSettings/pah';
import { readPahProviderConfigs } from './config';
import type { PahSchedule } from './liveStore';

export async function readPahOperatorConfig() {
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

function schedule(time?: SchedulerServiceTaskScheduleDefinition): PahSchedule {
  if (!time)
    return {
      interval: defaultSchedule.frequency * 60000,
      timeout: defaultSchedule.timeout * 60000,
      delay: 0,
    };
  if (time.scope === 'local') {
    throw new InvalidSetupSettings('Live PAH requires global scheduler scope.');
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

export function createPahLivePolicy(effective: Config, operator: Config) {
  const environment =
    effective.getOptionalString('auth.environment') ?? 'development';
  const root = operator.has(CATALOG_PROVIDERS_CONTENT)
    ? CATALOG_PROVIDERS_CONTENT
    : CATALOG_PROVIDERS_RHAAP;
  const binding = pahBinding(operator, root, environment, path =>
    operator.has(path),
  );
  const resolve = (values: Values) => {
    const patches = binding.setup.project(values);
    const roots: JsonObject = {};
    for (const [path, value] of patches) {
      if (operator.has(path)) continue;
      const keys = path.split('.');
      const leaf = keys.pop()!;
      let parent = roots;
      for (const key of keys) parent = (parent[key] ??= {}) as JsonObject;
      parent[leaf] = value as JsonValue;
    }
    const connection = ['baseUrl', 'token', 'checkSSL'].flatMap(key => {
      const value = effective.getOptional(`ansible.rhaap.${key}`);
      return value === undefined ? [] : [[key, value]];
    });
    const active = ConfigReader.fromConfigs([
      {
        context: 'live PAH',
        data: { ...roots, ansible: { rhaap: Object.fromEntries(connection) } },
      },
      { context: 'operator', data: operator.get() },
    ]);
    const first = runWithCatalogProvidersConfigRoot(root, () =>
      readPahProviderConfigs(active),
    )[0];
    return {
      environment: first?.id ?? environment,
      repositories: new Map(
        first?.pahRepositories.map(
          repository =>
            [repository.name, schedule(repository.schedule)] as const,
        ),
      ),
    };
  };
  return { resolve, seed: binding.seed(effective) };
}
