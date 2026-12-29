import { aapConnectionPaths } from '@ansible/aap-common';
import {
  pahRepositoryPath,
  pahSettingsEnabledKey,
} from '@ansible/automation-content-common';
import { ConfigReader, type Config } from '@backstage/config';
import type { ConfigSourceData } from '@backstage/config-loader';
import type { AdminSettingsState } from '@ansible/portal-extension-common';
import type { SettingsDocument } from './store';
import { readSetupManifests } from './setupManifests';

function hasDeclaration(data: unknown, path: string) {
  let value = data;
  for (const segment of path.split('.')) {
    if (value === null) return true;
    if (typeof value !== 'object' || !value || !Object.hasOwn(value, segment))
      return false;
    value = (value as Record<string, unknown>)[segment];
  }
  return value !== undefined;
}

export function settingsOwners(
  sources: ConfigSourceData[],
  environment: string,
) {
  const operator = ConfigReader.fromConfigs(sources);
  const root = operator.has('catalog.providers.content')
    ? 'catalog.providers.content'
    : 'catalog.providers.rhaap';
  const repositoriesPath = pahRepositoryPath(root, environment);
  const pahEnabledPath = `${root}.${environment}.sync.pahCollections.enabled`;
  const pahEnabled =
    operator.getOptionalBoolean(pahSettingsEnabledKey) ?? false;

  function field(paths: string[]): AdminSettingsState['fields'][string] {
    const declarations = sources.filter(source =>
      paths.some(path => hasDeclaration(source.data, path)),
    );
    if (declarations.some(source => source.context === 'env')) {
      return { source: 'environment', locked: true };
    }
    if (declarations.length) {
      return { source: 'file', locked: true };
    }
    return { source: 'database', locked: false };
  }

  function project(document: SettingsDocument): ConfigSourceData {
    const { baseUrl, token, clientId, clientSecret, checkSSL, oauthCheckSSL } =
      document.aap;
    const values: ConfigSourceData = {
      context: 'portal-settings',
      data: {
        ansible: {
          rhaap: {
            baseUrl,
            token,
            ...(checkSSL !== undefined && { checkSSL }),
          },
        },
        auth: {
          providers: {
            rhaap: {
              [environment]: {
                host: baseUrl,
                clientId,
                clientSecret,
                ...(oauthCheckSSL !== undefined && { checkSSL: oauthCheckSSL }),
              },
            },
          },
        },
      },
    };
    const pah = document.pah;
    if (pahEnabled && (pah || document.pahSyncEnabled !== undefined)) {
      const owner = root === 'catalog.providers.content' ? 'content' : 'rhaap';
      values.data.catalog = {
        providers: {
          [owner]: {
            [environment]: {
              sync: {
                pahCollections: {
                  ...(document.pahSyncEnabled !== undefined && {
                    enabled: document.pahSyncEnabled,
                  }),
                  ...(pah && {
                    repositories: pah.map(({ name, frequency, timeout }) => ({
                      name,
                      schedule: {
                        frequency: { minutes: frequency },
                        timeout: { minutes: timeout },
                      },
                    })),
                  }),
                },
              },
            },
          },
        },
      };
    }
    if (document.identity) {
      const owner =
        operator.has('catalog.providers.aap') ||
        !operator.has('catalog.providers.rhaap')
          ? 'aap'
          : 'rhaap';
      const catalog = values.data.catalog as
        | { providers: Record<string, Record<string, object>> }
        | undefined;
      const providers = catalog?.providers ?? {};
      providers[owner] = {
        ...providers[owner],
        [environment]: {
          ...providers[owner]?.[environment],
          ...document.identity,
        },
      };
      values.data.catalog = { ...catalog, providers };
    }
    const pluginSettings: Record<string, Record<string, unknown>> = {};
    for (const manifest of readSetupManifests(operator).values()) {
      const saved = document.setupContributions?.[manifest.id];
      if (
        saved?.version === manifest.version &&
        !field([manifest.path]).locked
      ) {
        (pluginSettings[manifest.owner] ??= {})[manifest.configKey] =
          saved.values;
      }
    }
    if (Object.keys(pluginSettings).length) {
      (values.data.ansible as Record<string, unknown>).pluginSettings =
        pluginSettings;
    }
    return values;
  }

  return {
    aapPaths: aapConnectionPaths(environment),
    repositoriesPath,
    pahEnabledPath,
    pahEnabled,
    project,
    effective: (document: SettingsDocument): Config =>
      ConfigReader.fromConfigs([project(document), ...sources]),
    field,
  };
}
