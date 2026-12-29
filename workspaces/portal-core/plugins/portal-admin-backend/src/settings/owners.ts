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
import {
  InvalidSetupSettings,
  projectSchedule,
  providerSetupBindings,
  type SetupProviderBinding,
} from './providerSetup';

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

function writeConfigValue(
  data: Record<string, unknown>,
  path: string,
  value: unknown,
) {
  const [key, ...rest] = path.split('.');
  let parent = data;
  let segment = key;
  for (const next of rest) {
    parent = (parent[segment] ??= {}) as Record<string, unknown>;
    segment = next;
  }
  parent[segment] = value;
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
  const pahSchedulePath = `${root}.${environment}.sync.pahCollections.schedule`;
  const aapOwner =
    operator.has('catalog.providers.aap') ||
    !operator.has('catalog.providers.rhaap')
      ? 'aap'
      : 'rhaap';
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

  function providerBindings(): SetupProviderBinding[] {
    return providerSetupBindings(
      operator,
      `catalog.providers.${aapOwner}.${environment}`,
      `${root}.${environment}`,
      path => field([path]).locked,
    );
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
    if (
      pahEnabled &&
      (pah ||
        document.pahSyncEnabled !== undefined ||
        document.pahDefaultSchedule)
    ) {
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
                  ...(document.pahDefaultSchedule && {
                    schedule: projectSchedule(document.pahDefaultSchedule),
                  }),
                  ...(pah && {
                    repositories: pah.map(repository =>
                      'frequency' in repository
                        ? {
                            name: repository.name,
                            schedule: projectSchedule(repository),
                          }
                        : { name: repository.name },
                    ),
                  }),
                },
              },
            },
          },
        },
      };
    }
    if (document.identity) {
      const catalog = values.data.catalog as
        | { providers: Record<string, Record<string, object>> }
        | undefined;
      const providers = catalog?.providers ?? {};
      providers[aapOwner] = {
        ...providers[aapOwner],
        [environment]: {
          ...providers[aapOwner]?.[environment],
          ...document.identity,
        },
      };
      values.data.catalog = { ...catalog, providers };
    }
    const contributions: NonNullable<SettingsDocument['setupContributions']> =
      document.setupContributions ?? {};
    if (Object.keys(contributions).length) {
      for (const { form, project: projectContribution } of providerBindings()) {
        const saved = contributions[form.id];
        if (saved?.version !== 1) continue;
        const editable = Object.fromEntries(
          Object.entries(saved.values).filter(
            ([key]) => !Object.hasOwn(form.locked, key),
          ),
        );
        if (!Object.keys(editable).length) continue;
        try {
          for (const [path, value] of projectContribution(editable)) {
            writeConfigValue(values.data, path, value);
          }
        } catch (error) {
          // An operator can revoke a connection or change a source lock
          // between revisions. Keep that change authoritative at startup.
          if (!(error instanceof InvalidSetupSettings)) throw error;
        }
      }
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
    pahSchedulePath,
    pahEnabled,
    providerBindings,
    project,
    effective: (document: SettingsDocument): Config =>
      ConfigReader.fromConfigs([project(document), ...sources]),
    field,
  };
}
