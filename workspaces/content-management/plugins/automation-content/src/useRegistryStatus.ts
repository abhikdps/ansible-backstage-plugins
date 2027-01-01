import { useCallback } from 'react';
import { useApi } from '@backstage/frontend-plugin-api';
import { useLiveSettingsValue } from '@ansible/portal-plugin-sdk';
import { automationContentApiRef } from './api';

export function useRegistryStatus(enabled = true) {
  const api = useApi(automationContentApiRef);
  const read = useCallback(
    (signal: AbortSignal) => api.getRegistryStatus(signal),
    [api],
  );
  return useLiveSettingsValue(read, enabled);
}
