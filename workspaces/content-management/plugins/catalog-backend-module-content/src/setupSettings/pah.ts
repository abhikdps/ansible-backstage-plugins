import type { Config } from '@backstage/config';
import {
  pahRepositoryPath,
  pahRepositorySettings,
  pahSetupSettings,
  validPahSchedule,
  type PahScheduleEdit,
} from '@ansible/automation-content-common/adminSettings';
import {
  defaultSchedule,
  formFor,
  getScheduleMinutes,
  hasScheduleEdit,
  InvalidSetupSettings,
  matchesSetupSchema,
  projectSchedule,
  resolveSetupSchedule,
  scheduleValues,
  type IsLocked,
  type SettingsAdminBinding,
  type SetupProviderBinding,
  type Values,
} from '@ansible/portal-plugin-node';
import { runWithCatalogProvidersConfigRoot } from '../catalogProviderConfig';
import {
  activePahProviderId,
  livePahEnabled,
  livePahPath,
} from '../pah/config';

type Repository = PahScheduleEdit | { name: string };

const otherEnvironment =
  'Another environment owns the active PAH provider. Change the deployment configuration to edit these settings.';

const storage: NonNullable<SetupProviderBinding['storage']> = {
  read: revision => ({
    ...(revision.pahSyncEnabled !== undefined && {
      enabled: revision.pahSyncEnabled,
    }),
    ...(revision.pah !== undefined && { repositories: revision.pah }),
    ...(revision.pahDefaultSchedule as Values | undefined),
  }),
  write: stored => ({
    ...(stored.enabled !== undefined && { pahSyncEnabled: stored.enabled }),
    ...(stored.repositories !== undefined && { pah: stored.repositories }),
    ...(hasScheduleEdit(stored) && {
      pahDefaultSchedule: resolveSetupSchedule(stored, defaultSchedule),
    }),
  }),
};

export function pahBinding(
  config: Config,
  root: string,
  environment: string,
  isLocked: IsLocked,
) {
  const sync = `${root}.${environment}.sync.pahCollections`;
  const enabledPath = `${sync}.enabled`;
  const schedulePath = `${sync}.schedule`;
  const repositoriesPath = pahRepositoryPath(root, environment);
  const paths: Record<string, string> = {
    enabled: enabledPath,
    frequency: schedulePath,
    timeout: schedulePath,
    repositories: repositoriesPath,
  };
  const enteredRepositories = (source: Config) =>
    source.getOptionalConfigArray(repositoriesPath) ?? [];
  const operatorEnabled = config.getOptionalBoolean(enabledPath);
  const explicitSchedule = (repository: Config) => ({
    name: repository.getString('name'),
    ...(repository.has('schedule') && scheduleValues(repository, 'schedule')),
  });
  const form = formFor(
    pahSetupSettings,
    paths,
    {
      enabled: operatorEnabled ?? false,
      ...scheduleValues(config, schedulePath),
      repositories: enteredRepositories(config).map(explicitSchedule),
    },
    isLocked,
  );

  const prepare = (values: Values) => {
    const repositories = values.repositories as Values[] | undefined;
    const configuredDefault = resolveSetupSchedule(values, defaultSchedule);
    const result = { ...values };
    if (repositories) {
      if (
        !repositories.every(
          repo =>
            typeof repo.name === 'string' &&
            /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(repo.name),
        ) ||
        new Set(repositories.map(repo => repo.name)).size !==
          repositories.length
      ) {
        throw new InvalidSetupSettings('Use unique PAH repository names.');
      }
      result.repositories = repositories.map(repo => {
        if (!hasScheduleEdit(repo)) return { name: repo.name };
        if (repo.frequency === undefined || repo.timeout === undefined) {
          throw new InvalidSetupSettings(
            'Enter both fields for a PAH repository schedule override.',
          );
        }
        return {
          name: repo.name,
          ...resolveSetupSchedule(repo, configuredDefault),
        };
      });
      if (
        !config.has(schedulePath) &&
        repositories.some(repo => !hasScheduleEdit(repo))
      ) {
        Object.assign(result, configuredDefault);
      }
    }
    if (
      (values.enabled ?? operatorEnabled) &&
      !(repositories ?? (form.values.repositories as Values[])).length
    ) {
      throw new InvalidSetupSettings(
        'Add a PAH repository before enabling sync. Turn off sync to remove the last repository.',
      );
    }
    return result;
  };

  const setup: SetupProviderBinding = {
    form,
    paths: [sync],
    storage,
    validate: prepare,
    prepare,
    project(stored) {
      return [
        ...(stored.enabled === undefined
          ? []
          : [[enabledPath, stored.enabled] as const]),
        ...(hasScheduleEdit(stored)
          ? [
              [
                schedulePath,
                projectSchedule(resolveSetupSchedule(stored, defaultSchedule)),
              ] as const,
            ]
          : []),
        ...(stored.repositories
          ? [
              [
                repositoriesPath,
                (stored.repositories as Repository[]).map(repository =>
                  'frequency' in repository
                    ? {
                        name: repository.name,
                        schedule: projectSchedule(repository),
                      }
                    : { name: repository.name },
                ),
              ] as const,
            ]
          : []),
      ];
    },
  };

  const activeEnvironment = (source: Config) =>
    runWithCatalogProvidersConfigRoot(root, () => activePahProviderId(source));
  const enabled = (source: Config) =>
    source.getOptionalBoolean(enabledPath) ??
    enteredRepositories(source).length > 0;

  const admin: SettingsAdminBinding = {
    settings: pahRepositorySettings,
    ...(livePahEnabled(config) && {
      live: {
        pluginId: 'catalog',
        path: livePahPath,
        readDocument: (values: Values) => ({
          version: 2 as const,
          ...storage.write(values),
        }),
        writeDocument: document => storage.read(document) ?? {},
      },
    }),
    headless: {
      fields: Object.keys(paths),
      readValues: values => ({
        ...values,
        repositories: values.repositorySettings,
      }),
    },
    read({ document, effective, field }) {
      const active = effective(document);
      const owner = activeEnvironment(active);
      const unmanaged = owner !== undefined && owner !== environment;
      const repositories = enteredRepositories(active);
      const repositoriesOwned = field([repositoriesPath]).locked;
      return {
        fields: Object.fromEntries(
          Object.entries(paths).map(([key, path]) => {
            const source = field([path]);
            let reason: string | undefined = form.locked[key];
            if (unmanaged)
              reason = key === 'enabled' ? otherEnvironment : undefined;
            return [
              key,
              {
                ...source,
                source:
                  source.locked || active.has(path) ? source.source : 'default',
                locked: unmanaged || source.locked,
                reason,
              },
            ];
          }),
        ),
        values: {
          enabled: enabled(active),
          ...scheduleValues(active, schedulePath),
          repositorySettings: repositories.map(repository => ({
            ...explicitSchedule(repository),
            ...(repositoriesOwned &&
              repository.has('schedule') && { deploymentSchedule: true }),
          })),
          repositories: repositories.map(repository => {
            const hasOverride = repository.has('schedule');
            const source = hasOverride ? repository : active;
            const path = hasOverride ? 'schedule' : schedulePath;
            return {
              name: repository.getString('name'),
              frequency: getScheduleMinutes(source, `${path}.frequency`),
              timeout: getScheduleMinutes(source, `${path}.timeout`),
            };
          }),
        },
      };
    },
    update({ document, effective, field }, patch) {
      const active = effective(document);
      const owner = activeEnvironment(active);
      if (owner !== undefined && owner !== environment)
        throw new InvalidSetupSettings(otherEnvironment);

      const previous = storage.read(document) ?? {};
      const repositories =
        (previous.repositories as Repository[] | undefined) ?? [];
      const legacy = Object.hasOwn(patch, 'name');
      let changes = patch;
      if (legacy) {
        if (!validPahSchedule(patch)) {
          throw new InvalidSetupSettings(
            'Enter a repository name and a timeout no greater than the sync interval.',
          );
        }
        const { name, frequency, timeout } = patch;
        const edited = { name, frequency, timeout };
        changes = {
          repositories: repositories.some(
            repository => repository.name === name,
          )
            ? repositories.map(repository =>
                repository.name === name ? edited : repository,
              )
            : [...repositories, edited],
        };
      }
      const locked = (key: string) => field([paths[key]]).locked;
      if (
        Object.keys(changes).some(
          key => !Object.hasOwn(paths, key) || locked(key),
        )
      ) {
        throw new InvalidSetupSettings(
          'Check the editable PAH settings. Deployment configuration owns the locked fields.',
        );
      }

      const values = { ...previous, ...changes };
      for (const key of ['frequency', 'timeout']) {
        if (changes[key] === null) delete values[key];
      }
      if (
        !legacy &&
        Object.hasOwn(changes, 'repositories') &&
        values.enabled === undefined &&
        !locked('enabled')
      ) {
        values.enabled = enabled(active);
      }
      const editable = Object.fromEntries(
        Object.entries(values).filter(([key]) => !locked(key)),
      );
      const repositoryField = form.schema.properties.repositories;
      const schema = {
        ...form.schema,
        properties: {
          ...form.schema.properties,
          ...(repositoryField.type === 'array' && {
            repositories: {
              ...repositoryField,
              // Existing one-row clients could build lists larger than the wizard limit.
              maxItems: Math.max(
                repositoryField.maxItems ?? 30,
                repositories.length + Number(legacy),
              ),
            },
          }),
        },
      };
      if (!matchesSetupSchema(schema, editable)) {
        throw new InvalidSetupSettings(
          'Check the PAH repository list, enablement, and schedule values.',
        );
      }
      const prepared = prepare(editable);
      const updated = { ...document, ...storage.write(prepared) };
      if (hasScheduleEdit(changes) && !hasScheduleEdit(prepared))
        delete updated.pahDefaultSchedule;

      const selected = activeEnvironment(effective(updated));
      if (selected !== undefined && selected !== environment) {
        throw new InvalidSetupSettings(
          'This change would activate a different environment’s PAH provider. Change the deployment configuration first.',
        );
      }
      return updated;
    },
  };

  function seed(effective: Config) {
    return Object.fromEntries(
      Object.entries({
        ...(effective.has(enabledPath) && { enabled: enabled(effective) }),
        ...(effective.has(schedulePath) &&
          scheduleValues(effective, schedulePath)),
        ...(effective.has(repositoriesPath) && {
          repositories: enteredRepositories(effective).map(explicitSchedule),
        }),
      }).filter(([key, value]) => value !== undefined && !isLocked(paths[key])),
    );
  }

  return { setup, admin, seed };
}
