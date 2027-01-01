import type { Config } from '@backstage/config';
import {
  createLiveCatalogSync,
  type LiveSyncServices,
} from '../liveSync/service';
import { readLiveOperatorConfig } from '../liveSync/policy';
import {
  fetchPahCollectionEntities,
  pahProviderName,
} from './collectionEntities';
import { PAHClient, type PAHService } from './PAHClient';
import { createPahLivePolicy } from './livePolicy';

export async function createLivePah(
  options: LiveSyncServices & {
    operator?: Config;
    client?: PAHService;
  },
) {
  const { config, logger } = options;
  const operator = options.operator ?? (await readLiveOperatorConfig());
  const policy = createPahLivePolicy(config, operator);
  const client =
    options.client ?? new PAHClient({ rootConfig: config, logger });
  const baseUrl = config.getOptionalString('ansible.rhaap.baseUrl') ?? '';
  const runtime = await createLiveCatalogSync({
    ...options,
    kind: 'pah',
    label: 'PAH',
    policy,
    aggregateId: environment => `LivePAHCollectionProvider:${environment}`,
    providerName: pahProviderName,
    sourceId: (environment, id) => `${environment}:pah:${id}`,
    fetch: (
      { environment, repository }: { environment: string; repository: string },
      signal,
    ) =>
      fetchPahCollectionEntities(
        client,
        baseUrl,
        environment,
        repository,
        signal,
      ),
  });
  type Provider = ReturnType<typeof runtime.cachedProviders>[number];
  const asPah = (provider: Provider) => ({
    ...provider,
    getPahRepositoryName: () => provider.name,
  });
  return {
    ...runtime,
    async providers() {
      return (await runtime.providers()).map(asPah);
    },
    cachedProviders() {
      return runtime.cachedProviders().map(asPah);
    },
  };
}
