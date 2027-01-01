import { useEffect, type ReactNode } from 'react';
import {
  discoveryApiRef,
  fetchApiRef,
  useApi,
} from '@backstage/core-plugin-api';
import { DynamicExtensionDiscovery } from '@ansible/portal-extension-host';
import { automationContentManifest } from '../manifest';
import { invalidateCollections } from './CollectionsCatalog/collectionsInvalidation';
import { gitReposCache } from './GitRepositories/gitReposCache';
import { syncPollingService } from './notifications';

/** Shared lifecycle and extension discovery for the moved content catalog pages. */
export function ContentCatalogBoundary({
  children,
}: Readonly<{ children: ReactNode }>) {
  const discoveryApi = useApi(discoveryApiRef);
  const fetchApi = useApi(fetchApiRef);

  useEffect(() => {
    syncPollingService.initialize(discoveryApi, fetchApi);
  }, [discoveryApi, fetchApi]);

  useEffect(() => {
    let refreshRepositories: ReturnType<typeof setTimeout> | undefined;
    const refreshGit = () => {
      gitReposCache.invalidateFetchedData();
      clearTimeout(refreshRepositories);
      // Catalog processing may finish just after the sync status changes.
      refreshRepositories = setTimeout(
        () => gitReposCache.invalidateFetchedData(),
        3000,
      );
    };
    const unsubscribeCollections = syncPollingService.addInvalidator(() =>
      invalidateCollections(),
    );
    const unsubscribeRepositories =
      syncPollingService.addInvalidator(refreshGit);
    window.addEventListener('focus', refreshGit);

    return () => {
      unsubscribeCollections();
      unsubscribeRepositories();
      window.removeEventListener('focus', refreshGit);
      clearTimeout(refreshRepositories);
    };
  }, []);

  return (
    <>
      <DynamicExtensionDiscovery manifests={[automationContentManifest]} />
      {children}
    </>
  );
}
