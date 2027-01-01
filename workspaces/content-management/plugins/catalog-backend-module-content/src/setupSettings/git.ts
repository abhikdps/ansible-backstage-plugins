import type { Config } from '@backstage/config';
import {
  gitDiscoverySettings,
  gitDiscoverySetupSettings,
} from '@ansible/automation-content-common/setupSettings';
import {
  asCsv,
  commaList,
  formFor,
  hasScheduleEdit,
  InvalidSetupSettings,
  projectSchedule,
  resolveSetupSchedule,
  scheduleFields,
  scheduleValues,
  withRowChoices,
  type IsLocked,
  type Patch,
  type SetupProviderBinding,
  type SettingsAdminBinding,
  type Values,
} from '@ansible/portal-plugin-node';
import { discoveryAdminSettings } from './discoveryAdmin';
import { liveGitEnabled, liveGitPath } from '../git/config';

function configuredGitSources(config: Config, path: string) {
  return (['github', 'gitlab'] as const).flatMap(kind =>
    (config.getOptionalConfigArray(`${path}.${kind}`) ?? []).flatMap(host =>
      (host.getOptionalConfigArray('orgs') ?? []).map(organization => ({
        connection: `${kind}:${host.getOptionalString('host') ?? (kind === 'github' ? 'github.com' : 'gitlab.com')}`,
        name: organization.getString('name'),
        branches: asCsv(organization.getOptionalStringArray('branches')),
        tags: asCsv(organization.getOptionalStringArray('tags')),
        galaxyFilePaths: asCsv(
          organization.getOptionalStringArray('galaxyFilePaths'),
        ),
        crawlDepth: organization.getOptionalNumber('crawlDepth'),
        ...(organization.has('schedule') &&
          scheduleValues(organization, 'schedule')),
      })),
    ),
  );
}

export function gitBinding(config: Config, root: string, isLocked: IsLocked) {
  const path = `${root}.sync.ansibleGitContents`;
  const enabledPath = `${path}.enabled`;
  const schedulePath = `${path}.schedule`;
  const providers = `${path}.providers`;
  const permitted = new Map(
    (['github', 'gitlab'] as const).flatMap(kind =>
      (config.getOptionalConfigArray(`integrations.${kind}`) ?? []).map(
        integration => {
          const host = integration.getString('host');
          const id = `${kind}:${host}`;
          return [
            id,
            {
              kind,
              host,
              value: id,
              label: `${kind === 'github' ? 'GitHub' : 'GitLab'} · ${host}`,
            },
          ] as const;
        },
      ),
    ),
  );
  const enabled =
    config.getOptionalBoolean(enabledPath) ?? config.has(providers);
  const existing = configuredGitSources(config, providers);
  const fallback = { frequency: 120, timeout: 30 };
  const configPaths: Record<string, string> = {
    enabled: enabledPath,
    sources: providers,
    ...scheduleFields(schedulePath),
  };
  const choices = [...permitted.values()].map(({ value, label }) => ({
    value,
    label,
  }));
  const form = formFor(
    withRowChoices(gitDiscoverySetupSettings, 'sources', 'connection', choices),
    configPaths,
    {
      enabled,
      sources: existing,
      ...scheduleValues(config, schedulePath, fallback),
    },
    isLocked,
  );
  if (!permitted.size && !form.locked.sources) {
    form.locked.sources =
      'Add an approved GitHub or GitLab integration in deployment configuration.';
  }
  const setup: SetupProviderBinding = {
    form,
    paths: [path],
    project(values) {
      const result: Patch[] = [];
      const submitted = values.sources as Values[] | undefined;
      const nextEnabled = values.enabled ?? enabled;
      if (nextEnabled && !(submitted ?? existing).length) {
        throw new InvalidSetupSettings(
          'Add a Git source before enabling discovery.',
        );
      }
      if ('enabled' in values || (submitted && !isLocked(enabledPath))) {
        result.push([enabledPath, nextEnabled]);
      }
      if (
        !isLocked(schedulePath) &&
        (hasScheduleEdit(values) || (nextEnabled && !config.has(schedulePath)))
      ) {
        result.push([
          schedulePath,
          projectSchedule(resolveSetupSchedule(values, fallback)),
        ]);
      }
      if (!submitted) return result;
      const seen = new Set<string>();
      const byProvider: Partial<
        Record<
          'github' | 'gitlab',
          Array<{ name: string; host: string; orgs: Values[] }>
        >
      > = {};
      for (const source of submitted) {
        const scm = permitted.get(String(source.connection));
        const name = String(source.name).trim();
        const segments = name.split('/');
        const key = `${source.connection}/${name.toLowerCase()}`;
        if (
          !scm ||
          seen.has(key) ||
          (scm.kind === 'github' && segments.length !== 1) ||
          segments.some(
            segment => !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(segment),
          )
        ) {
          throw new InvalidSetupSettings(
            'Use a unique organization or group from an approved SCM connection.',
          );
        }
        seen.add(key);
        const hosts = (byProvider[scm.kind] ??= []);
        let host = hosts.find(entry => entry.host === scm.host);
        if (!host) {
          host = { host: scm.host, name: scm.host, orgs: [] };
          hosts.push(host);
        }
        const org: Values = { name };
        for (const field of ['branches', 'tags', 'galaxyFilePaths'] as const) {
          const list = commaList(source[field]);
          if (
            field === 'galaxyFilePaths' &&
            list.some(
              item =>
                item
                  .split('/')
                  .some(
                    segment => !segment || segment === '.' || segment === '..',
                  ) || /[\\?#]/.test(item),
            )
          ) {
            throw new InvalidSetupSettings(
              'Enter Galaxy file paths relative to the repository.',
            );
          }
          if (list.length) org[field] = list;
        }
        if (source.crawlDepth !== undefined) org.crawlDepth = source.crawlDepth;
        if (hasScheduleEdit(source)) {
          const common = config.has(schedulePath)
            ? scheduleValues(config, schedulePath, fallback)
            : resolveSetupSchedule(values, fallback);
          if (
            (source.frequency ?? common.frequency) === undefined ||
            (source.timeout ?? common.timeout) === undefined
          ) {
            throw new InvalidSetupSettings(
              'Enter both interval and timeout to override the deployment schedule.',
            );
          }
          org.schedule = projectSchedule(
            resolveSetupSchedule(source, {
              frequency: common.frequency ?? fallback.frequency,
              timeout: common.timeout ?? fallback.timeout,
            }),
          );
        }
        host.orgs.push(org);
      }
      result.push([providers, byProvider]);
      return result;
    },
  };
  const admin: SettingsAdminBinding = discoveryAdminSettings(
    gitDiscoverySettings,
    setup,
    configPaths,
    { sources: choices },
  );
  if (liveGitEnabled(config)) {
    const id = gitDiscoverySettings.id;
    admin.live = {
      pluginId: 'catalog',
      path: liveGitPath,
      readDocument: values => ({
        version: 2,
        setupContributions: { [id]: { version: 1, values } },
      }),
      writeDocument: document =>
        document.setupContributions?.[id]?.values ?? {},
    };
  }

  function seed(effective: Config) {
    const values: Values = {
      ...(effective.has(enabledPath) && {
        enabled: effective.getBoolean(enabledPath),
      }),
      ...(effective.has(schedulePath) &&
        scheduleValues(effective, schedulePath)),
      ...(effective.has(providers) && {
        sources: configuredGitSources(effective, providers),
      }),
    };
    return Object.fromEntries(
      Object.entries(values).filter(
        ([name, value]) => value !== undefined && !isLocked(configPaths[name]),
      ),
    );
  }

  return { setup, admin, seed };
}
