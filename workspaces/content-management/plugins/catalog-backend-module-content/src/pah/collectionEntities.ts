import type { PAHService } from './PAHClient';
import { pahCollectionParser } from '../providers/ansible-collections/entityParser';
import { stampLatestVersionAnnotations } from '../providers/versionUtils';

export async function fetchPahCollectionEntities(
  service: PAHService,
  baseUrl: string,
  environment: string,
  repository: string,
  signal?: AbortSignal,
) {
  const collections = await service.syncCollectionsByRepositories(
    [repository],
    100,
    signal,
  );
  if (signal?.aborted) return [];
  const entities = collections.map(collection =>
    pahCollectionParser({
      baseUrl,
      collection,
      sourceId: `${environment}:pah:${repository}`,
    }),
  );
  stampLatestVersionAnnotations(entities);
  return entities;
}

export const pahProviderName = (environment: string, repository: string) =>
  `PAHCollectionProvider:${environment}:${repository}`;
