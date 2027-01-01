import { useCallback } from 'react';
import {
  configApiRef,
  discoveryApiRef,
  fetchApiRef,
  useApi,
  useApiHolder,
} from '@backstage/core-plugin-api';
import { AAP_BACKEND_PLUGIN_ID } from '@ansible/aap-common/constants';
import {
  aapFeedbackPath,
  aapPresentationSettingsPath,
  type AapPresentationSettings,
} from '@ansible/aap-common';
import { useLiveSettingsValue } from '@ansible/portal-plugin-sdk';

export function usePresentationSettings() {
  const config = useApi(configApiRef);
  const apis = useApiHolder();
  const read = useCallback(
    async (signal: AbortSignal): Promise<AapPresentationSettings> => {
      const discovery = apis.get(discoveryApiRef);
      const fetchApi = apis.get(fetchApiRef);
      if (!discovery || !fetchApi)
        throw new Error('Presentation settings service unavailable');
      const base = await discovery.getBaseUrl(AAP_BACKEND_PLUGIN_ID);
      const response = await fetchApi.fetch(
        `${base}${aapPresentationSettingsPath}`,
        { signal },
      );
      if (!response.ok) throw new Error('Presentation settings unavailable');
      return response.json();
    },
    [apis],
  );
  const { value } = useLiveSettingsValue(
    read,
    config.getOptionalBoolean('ansible.portal.settings.enabled') === true,
  );
  return {
    feedbackEnabled:
      value?.feedbackEnabled ??
      config.getOptionalBoolean(aapFeedbackPath) ??
      false,
    automationHubUrl: value?.automationHubUrl,
  };
}
