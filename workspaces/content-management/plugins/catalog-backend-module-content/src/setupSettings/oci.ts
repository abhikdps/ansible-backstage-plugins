import { ConfigReader, type Config } from '@backstage/config';
import {
  ociDiscoverySettings,
  ociDiscoverySetupSettings,
} from '@ansible/automation-content-common/setupSettings';
import {
  asCsv,
  commaList,
  defaultSchedule,
  formFor,
  hasScheduleEdit,
  InvalidSetupSettings,
  projectSchedule,
  resolveSetupSchedule,
  scheduleValues,
  withRowChoices,
  type IsLocked,
  type Patch,
  type SetupProviderBinding,
  type Values,
} from '@ansible/portal-plugin-node';
import { discoveryAdminSettings } from './discoveryAdmin';
import { projectLiveSettings } from '../liveSync/policy';

const ociRoot = 'catalog.providers.automationContent';
export const liveOciPath = '/internal/live-oci/settings';
export const liveOciCatalogPath = '/internal/live-oci/catalog';

export function liveOciEnabled(config: Config) {
  if (!config.getOptionalBoolean('ansible.portal.settings.enabled'))
    return false;
  const database = config.getOptionalConfig('backend.database');
  const base = database?.getOptionalString('client');
  const persistent = (plugin: string) => {
    const client =
      database?.getOptionalString(`plugin.${plugin}.client`) ?? base;
    if (client === 'pg') return true;
    if (client !== 'sqlite3' && client !== 'better-sqlite3') return false;
    const connection =
      database?.getOptional(`plugin.${plugin}.connection`) ??
      (client === base ? database?.getOptional('connection') : undefined);
    const filename =
      typeof connection === 'object' && connection && 'filename' in connection
        ? connection.filename
        : connection;
    return (
      typeof filename !== 'string' ||
      Boolean(
        filename &&
          !filename.includes(':memory:') &&
          !/[?&]mode=memory(?:&|$)/.test(filename),
      )
    );
  };
  const operatorSchedules = config.getOptionalConfigArray(
    `${ociRoot}.registries`,
  );
  return (
    persistent('catalog') &&
    persistent('automation-content') &&
    !operatorSchedules?.some(
      registry => registry.getOptionalString('schedule.scope') === 'local',
    )
  );
}

export function createOciPolicy(effective: Config, operator: Config) {
  const binding = ociBinding(operator, path => operator.has(path));
  const active = ociBinding(effective, () => false).setup.form.values;
  return {
    seed: Object.fromEntries(
      Object.entries(active).filter(
        ([key, value]) =>
          value !== undefined &&
          effective.has(`${ociRoot}.${key}`) &&
          !operator.has(`${ociRoot}.${key}`),
      ),
    ),
    project(values: Values) {
      const delegated = Object.fromEntries(
        Object.entries(values).filter(
          ([key]) => !operator.has(`${ociRoot}.${key}`),
        ),
      );
      const patches = binding.setup.project(delegated);
      return ConfigReader.fromConfigs([
        { context: 'live OCI', data: projectLiveSettings(operator, patches) },
        { context: 'operator', data: operator.get() },
      ]);
    },
  };
}

export function ociBinding(config: Config, isLocked: IsLocked) {
  const registriesPath = `${ociRoot}.registries`;
  const ownerPath = `${ociRoot}.owner`;
  const approvals =
    config.getOptionalConfigArray(`${ociRoot}.approvedRegistries`) ?? [];
  const permitted = new Map(
    approvals.map(item => [item.getString('name'), item]),
  );
  if (permitted.size !== approvals.length) {
    throw new Error('Approved OCI registry names must be unique.');
  }
  const existing = config.getOptionalConfigArray(registriesPath) ?? [];
  const configPaths = { owner: ownerPath, registries: registriesPath };
  const choices = [...permitted.keys()].map(name => ({
    value: name,
    label: name,
  }));
  const form = formFor(
    withRowChoices(
      ociDiscoverySetupSettings,
      'registries',
      'registry',
      choices,
    ),
    configPaths,
    {
      owner: config.getOptionalString(ownerPath),
      registries: existing.map(entry => ({
        registry: entry.getString('name'),
        namespaces: asCsv(entry.getOptionalStringArray('namespaces')),
        repositories: asCsv(entry.getOptionalStringArray('repositories')),
        owner: entry.getOptionalString('owner'),
        system: entry.getOptionalString('system'),
        ...(entry.has('schedule') && scheduleValues(entry, 'schedule')),
        repositoryTags: (
          entry.getOptionalConfigArray('repositoryTags') ?? []
        ).map(item => ({
          repository: item.getString('repository'),
          tags: asCsv(item.getStringArray('tags')),
        })),
      })),
    },
    isLocked,
  );
  if (!existing.length && !permitted.size) {
    form.description =
      'Add an approved OCI registry in deployment configuration to enable discovery.';
    form.locked.registries ??= 'No deployment-approved registry is available.';
    form.locked.owner ??= 'Available when a registry is configured.';
  }

  const setup: SetupProviderBinding = {
    form,
    paths: [ociRoot],
    project(values) {
      const result: Patch[] = [];
      if (typeof values.owner === 'string' && values.owner.trim()) {
        result.push([ownerPath, values.owner.trim()]);
      }
      if (!Array.isArray(values.registries)) return result;
      const seen = new Set<string>();
      const registries = (values.registries as Values[]).map(entry => {
        const name = String(entry.registry);
        const approved = permitted.get(name);
        if (!approved || seen.has(name)) {
          throw new InvalidSetupSettings(
            'Select each deployment-approved registry at most once.',
          );
        }
        seen.add(name);
        // Only the deployed connection fields can enter the projected
        // registry. The wizard owns discovery, ownership and scheduling.
        const registry: Values = {
          name,
          url: approved.getString('url'),
          auth: approved.getOptionalConfig('auth')?.get(),
          insecure: approved.getOptionalBoolean('insecure'),
          caFile: approved.getOptionalString('caFile'),
          rewriteAuthRealmHost: approved.getOptionalBoolean(
            'rewriteAuthRealmHost',
          ),
        };
        for (const key of ['namespaces', 'repositories'] as const) {
          const names = commaList(entry[key]);
          if (
            names.some(
              item =>
                !/^[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*$/.test(
                  item,
                ),
            )
          ) {
            throw new InvalidSetupSettings(
              'Enter lowercase OCI namespace and repository names.',
            );
          }
          if (names.length) registry[key] = names;
        }
        if (!registry.namespaces && !registry.repositories) {
          throw new InvalidSetupSettings(
            'Enter a namespace or explicit repository for each OCI registry.',
          );
        }
        for (const key of ['owner', 'system'] as const) {
          if (typeof entry[key] === 'string' && entry[key].trim())
            registry[key] = entry[key].trim();
        }
        if (hasScheduleEdit(entry)) {
          registry.schedule = {
            ...projectSchedule(resolveSetupSchedule(entry, defaultSchedule)),
            initialDelay: { seconds: 45 },
          };
        }
        const tags = new Set<string>();
        if (
          Array.isArray(entry.repositoryTags) &&
          entry.repositoryTags.length
        ) {
          registry.repositoryTags = (entry.repositoryTags as Values[]).map(
            item => {
              const repository = String(item.repository).trim();
              const list = commaList(item.tags);
              if (
                tags.has(repository) ||
                !/^[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*$/.test(
                  repository,
                ) ||
                !list.length ||
                list.some(
                  tag =>
                    tag.length > 63 ||
                    !/^[a-z0-9:+#]+(-[a-z0-9:+#]+)*$/.test(tag),
                )
              ) {
                throw new InvalidSetupSettings(
                  'Use a unique repository and valid catalog tags for each repository tag entry.',
                );
              }
              tags.add(repository);
              return { repository, tags: list };
            },
          );
        }
        return Object.fromEntries(
          Object.entries(registry).filter(([, value]) => value !== undefined),
        );
      });
      result.push([registriesPath, registries]);
      return result;
    },
  };
  const admin = discoveryAdminSettings(
    ociDiscoverySettings,
    setup,
    configPaths,
    {
      registries: choices,
    },
  );
  if (liveOciEnabled(config)) {
    const id = ociDiscoverySettings.id;
    admin.live = {
      pluginId: 'automation-content',
      path: liveOciPath,
      readDocument: values => ({
        version: 2,
        setupContributions: { [id]: { version: 1, values } },
      }),
      writeDocument: document =>
        document.setupContributions?.[id]?.values ?? {},
    };
  }
  return { setup, admin };
}
