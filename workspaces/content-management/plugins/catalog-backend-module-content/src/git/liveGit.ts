import { ConfigReader, type Config } from '@backstage/config';
import { InvalidSetupSettings, type Values } from '@ansible/portal-plugin-node';
import {
  CATALOG_PROVIDERS_CONTENT,
  CATALOG_PROVIDERS_RHAAP,
  runWithCatalogProvidersConfigRoot,
} from '../catalogProviderConfig';
import {
  createLiveCatalogSync,
  type LiveSource,
  type LiveSyncServices,
} from '../liveSync/service';
import {
  projectLiveSettings,
  readLiveOperatorConfig,
  toLiveSchedule,
} from '../liveSync/policy';
import { gitBinding } from '../setupSettings/git';
import { readAnsibleGitContentsConfigs } from '../providers/config';
import { AnsibleGitContentsProvider } from '../providers/AnsibleGitContentsProvider';
import { generateSourceId } from '../providers/ansible-collections/utils';
import { ScmCrawlerFactory } from '../providers/ansible-collections/scm';
import type { AnsibleGitContentsSourceConfig } from '../providers/types';

export function createGitLivePolicy(effective: Config, operator: Config) {
  const environment =
    effective.getOptionalString('auth.environment') ?? 'development';
  const root = effective.has(CATALOG_PROVIDERS_CONTENT)
    ? CATALOG_PROVIDERS_CONTENT
    : CATALOG_PROVIDERS_RHAAP;
  const binding = gitBinding(operator, `${root}.${environment}`, path =>
    operator.has(path),
  );
  let lastValues: string | undefined;
  let lastSources: Map<string, LiveSource<AnsibleGitContentsSourceConfig>>;
  return {
    seed: binding.seed(effective),
    resolve(values: Values) {
      const encoded = JSON.stringify(values);
      if (encoded !== lastValues) {
        const projected = projectLiveSettings(
          operator,
          binding.setup.project(values),
        );
        const combined = ConfigReader.fromConfigs([
          { context: 'live Git', data: projected },
          { context: 'operator', data: operator.get() },
        ]);
        const definitions = runWithCatalogProvidersConfigRoot(root, () =>
          readAnsibleGitContentsConfigs(combined),
        );
        const sources = new Map<
          string,
          LiveSource<AnsibleGitContentsSourceConfig>
        >();
        for (const source of definitions) {
          const id = generateSourceId(source);
          if (sources.has(id)) {
            throw new InvalidSetupSettings(
              'Two Git discovery sources have the same catalog identity.',
            );
          }
          const { schedule, ...scan } = source;
          sources.set(id, {
            source,
            schedule: toLiveSchedule('Git discovery', schedule),
            fingerprint: JSON.stringify(scan),
          });
        }
        lastSources = sources;
        lastValues = encoded;
      }
      return { environment, sources: lastSources };
    },
  };
}

export async function createLiveGit(options: LiveSyncServices) {
  const { config, logger } = options;
  const policy = createGitLivePolicy(config, await readLiveOperatorConfig());
  const crawlerFactory = new ScmCrawlerFactory({ rootConfig: config, logger });
  return createLiveCatalogSync({
    ...options,
    kind: 'git',
    label: 'Git discovery',
    policy,
    aggregateId: environment => `LiveAnsibleGitContentsProvider:${environment}`,
    providerName: (_environment, id) => `AnsibleGitContentsProvider:${id}`,
    sourceId: (_environment, id) => id,
    fetch: (source, signal) =>
      AnsibleGitContentsProvider.discoverSnapshot(
        source,
        crawlerFactory,
        logger,
        signal,
      ),
    count: entities =>
      entities.filter(entity => entity.spec?.type === 'ansible-collection')
        .length,
  });
}
