import { aapConnectionPaths } from '@ansible/aap-common';
import {
  pahRepositoryPath,
  pahSettingsEnabledKey,
} from '@ansible/automation-content-common';
import { ConfigReader, type Config } from '@backstage/config';
import type { ConfigSourceData } from '@backstage/config-loader';
import type { AdminSettingsState } from '@ansible/portal-extension-common';
import type { SettingsDocument } from './store';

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
    const { baseUrl, token, clientId, clientSecret } = document.aap;
    const values: ConfigSourceData = {
      context: 'portal-settings',
      data: {
        ansible: { rhaap: { baseUrl, token } },
        auth: {
          providers: {
            rhaap: { [environment]: { host: baseUrl, clientId, clientSecret } },
          },
        },
      },
    };
    const pah = document.pah;
    if (pahEnabled && pah?.length) {
      const owner = root === 'catalog.providers.content' ? 'content' : 'rhaap';
      values.data.catalog = {
        providers: {
          [owner]: {
            [environment]: {
              sync: {
                pahCollections: {
                  repositories: pah.map(({ name, frequency, timeout }) => ({
                    name,
                    schedule: {
                      frequency: { minutes: frequency },
                      timeout: { minutes: timeout },
                    },
                  })),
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
    return values;
  }

  return {
    aapPaths: aapConnectionPaths(environment),
    repositoriesPath,
    pahEnabled,
    project,
    effective: (document: SettingsDocument): Config =>
      ConfigReader.fromConfigs([project(document), ...sources]),
    field,
  };
}
