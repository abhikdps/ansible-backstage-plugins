import type { Config } from '@backstage/config';
import {
  aapAutomationHubSettings,
  aapLiveAutomationHubPath,
  automationHubShortcutPath as path,
} from '@ansible/aap-common';
import { AAP_BACKEND_PLUGIN_ID } from '@ansible/aap-common/constants';
import {
  bindLiveSettings,
  InvalidSetupSettings,
  operatorLock,
  parsePublicHttpsUrl,
  type SettingsAdminBinding,
  type SetupProviderBinding,
} from '@ansible/portal-plugin-node';

const defaultChoice = {
  value: 'red-hat-default',
  label: 'Use Red Hat default',
};

function approvedEndpoints(config: Config) {
  const endpoints = new Map<string, { label: string; url: string }>();
  const urls = new Set<string>();
  for (const entry of config.getOptionalConfigArray(
    'ansible.automationHubSettings.approvedEndpoints',
  ) ?? []) {
    const id = entry.getString('id');
    const label = entry.getString('label').trim();
    const url = parsePublicHttpsUrl(entry.getString('url'))?.href;
    if (
      !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id) ||
      id === defaultChoice.value ||
      !label ||
      !url ||
      endpoints.has(id) ||
      urls.has(url)
    ) {
      throw new Error(
        'Automation Hub approvals require unique IDs and HTTPS URLs, and a display label for each destination.',
      );
    }
    endpoints.set(id, { label, url });
    urls.add(url);
  }
  return endpoints;
}

export function automationHubPolicy(config: Config) {
  const endpoints = approvedEndpoints(config);
  return {
    options: [
      defaultChoice,
      ...Array.from(endpoints, ([value, { label }]) => ({ value, label })),
    ],
    endpoint(choice: unknown) {
      return typeof choice === 'string'
        ? endpoints.get(choice)?.url
        : undefined;
    },
    accepts(choice: unknown) {
      return (
        choice === defaultChoice.value ||
        (typeof choice === 'string' && endpoints.has(choice))
      );
    },
    selection(value: string | undefined) {
      const url = parsePublicHttpsUrl(value)?.href;
      return [...endpoints].find(([, endpoint]) => endpoint.url === url)?.[0];
    },
  };
}

export function automationHubBinding(config: Config): {
  setup: SetupProviderBinding;
  admin: SettingsAdminBinding;
} {
  const policy = automationHubPolicy(config);
  const { options } = policy;
  const settings = aapAutomationHubSettings;

  return {
    setup: {
      form: { ...settings, values: {}, locked: {} },
      adminOnly: true,
      paths: [path],
      frontendPaths: [{ path, type: 'https-url' }],
      project: values => {
        if (!policy.accepts(values.endpoint)) {
          throw new InvalidSetupSettings(
            'Select an approved Automation Hub destination.',
          );
        }
        return [[path, policy.endpoint(values.endpoint)]];
      },
    },
    admin: bindLiveSettings(
      config,
      {
        settings,
        headless: { fields: ['endpoint'], clearFields: ['endpoint'] },
        read({ document, effective, field }) {
          const source = field([path]);
          const url = effective(document).getOptionalString(path);
          if (source.locked) {
            return {
              values: {
                endpoint: url
                  ? (parsePublicHttpsUrl(url)?.href ??
                    'Configured by deployment')
                  : defaultChoice.label,
              },
              fields: { endpoint: { ...source, reason: operatorLock } },
            };
          }
          const selection = policy.selection(url);
          const explicitDefault =
            document.setupContributions?.[settings.id]?.values.endpoint ===
            defaultChoice.value;
          return {
            values: { endpoint: selection ?? defaultChoice.value },
            fields: {
              endpoint: {
                ...source,
                source:
                  selection || explicitDefault ? source.source : 'default',
                options,
              },
            },
          };
        },
        update({ document, effective, field }, patch) {
          if (field([path]).locked)
            throw new InvalidSetupSettings(operatorLock);
          if (
            Object.keys(patch).length !== 1 ||
            !policy.accepts(patch.endpoint)
          ) {
            throw new InvalidSetupSettings(
              'Select an approved Automation Hub destination.',
            );
          }
          const url = policy.endpoint(patch.endpoint);
          if (url === effective(document).getOptionalString(path))
            return document;
          return {
            ...document,
            setupContributions: {
              ...document.setupContributions,
              [settings.id]: {
                version: 1,
                values: { endpoint: patch.endpoint },
              },
            },
          };
        },
      },
      { pluginId: AAP_BACKEND_PLUGIN_ID, path: aapLiveAutomationHubPath },
    ),
  };
}
