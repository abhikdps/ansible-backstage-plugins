import { supportsLiveSync } from '../liveSync/capability';
import { getResolvedCatalogProvidersConfig } from '../catalogProviderConfig';
import {
  readSchedulerServiceTaskScheduleDefinitionFromConfig,
  type SchedulerServiceTaskScheduleDefinition,
} from '@backstage/backend-plugin-api';

import type { Config } from '@backstage/config';

export const livePahPath = '/internal/portal-settings/pah';

export function livePahEnabled(config: Config) {
  return supportsLiveSync(config, 'pahCollections');
}

export type PAHRepositoryConfig = {
  name: string;
  schedule: SchedulerServiceTaskScheduleDefinition | undefined;
};
export type PAHProviderConfig = {
  id: string;
  baseUrl: string;
  token: string;
  checkSSL: boolean;
  pahRepositories: PAHRepositoryConfig[];
};

function eligiblePahProviders(config: Config) {
  const providers = getResolvedCatalogProvidersConfig(config, {
    validateIdentity: false,
  });
  if (!providers) return [];
  return providers.keys().flatMap(id => {
    const provider = providers.getConfig(id);
    if (provider.getOptionalBoolean('sync.pahCollections.enabled') === false)
      return [];
    const repositories = provider.getOptionalConfigArray(
      'sync.pahCollections.repositories',
    );
    return repositories?.length ? [{ id, provider, repositories }] : [];
  });
}

export function activePahProviderId(config: Config) {
  return eligiblePahProviders(config)[0]?.id;
}

/** Retain the legacy endpoint, first-provider selection, schedules and enable flag. */
export function readPahProviderConfigs(config: Config): PAHProviderConfig[] {
  return eligiblePahProviders(config).map(({ id, provider, repositories }) => {
    const schedule = provider.has('sync.pahCollections.schedule')
      ? readSchedulerServiceTaskScheduleDefinitionFromConfig(
          provider.getConfig('sync.pahCollections.schedule'),
        )
      : undefined;
    return {
      id,
      baseUrl: config.getString('ansible.rhaap.baseUrl'),
      token: config.getString('ansible.rhaap.token'),
      checkSSL: config.getOptionalBoolean('ansible.rhaap.checkSSL') ?? true,
      pahRepositories: repositories.map(repository => ({
        name: repository.getString('name'),
        schedule: repository.has('schedule')
          ? readSchedulerServiceTaskScheduleDefinitionFromConfig(
              repository.getConfig('schedule'),
            )
          : schedule,
      })),
    };
  });
}
