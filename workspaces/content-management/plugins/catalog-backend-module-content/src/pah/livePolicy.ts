import { ConfigReader, type Config } from '@backstage/config';
import type { Values } from '@ansible/portal-plugin-node';
import {
  CATALOG_PROVIDERS_CONTENT,
  CATALOG_PROVIDERS_RHAAP,
  runWithCatalogProvidersConfigRoot,
} from '../catalogProviderConfig';
import { pahBinding } from '../setupSettings/pah';
import { readPahProviderConfigs } from './config';
import { projectLiveSettings, toLiveSchedule } from '../liveSync/policy';

export function createPahLivePolicy(effective: Config, operator: Config) {
  const environment =
    effective.getOptionalString('auth.environment') ?? 'development';
  const root = effective.has(CATALOG_PROVIDERS_CONTENT)
    ? CATALOG_PROVIDERS_CONTENT
    : CATALOG_PROVIDERS_RHAAP;
  const binding = pahBinding(operator, root, environment, path =>
    operator.has(path),
  );
  const resolve = (values: Values) => {
    const patches = binding.setup.project(values);
    const roots = projectLiveSettings(operator, patches);
    const connection = ['baseUrl', 'token', 'checkSSL'].flatMap(key => {
      const value = effective.getOptional(`ansible.rhaap.${key}`);
      return value === undefined ? [] : [[key, value]];
    });
    const active = ConfigReader.fromConfigs([
      {
        context: 'live PAH',
        data: { ...roots, ansible: { rhaap: Object.fromEntries(connection) } },
      },
      { context: 'operator', data: operator.get() },
    ]);
    const first = runWithCatalogProvidersConfigRoot(root, () =>
      readPahProviderConfigs(active),
    )[0];
    const activeEnvironment = first?.id ?? environment;
    return {
      environment: activeEnvironment,
      sources: new Map(
        first?.pahRepositories.map(
          repository =>
            [
              repository.name,
              {
                schedule: toLiveSchedule('PAH', repository.schedule),
                source: {
                  environment: activeEnvironment,
                  repository: repository.name,
                },
              },
            ] as const,
        ),
      ),
    };
  };
  return { resolve, seed: binding.seed(effective) };
}
