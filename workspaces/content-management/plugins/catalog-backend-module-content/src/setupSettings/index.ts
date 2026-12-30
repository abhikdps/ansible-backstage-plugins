import {
  pahRepositoryPath,
  pahRepositorySettings,
  pahSettingsEnabledKey,
  pahSetupSettings,
  validPahSchedule,
  type PahScheduleEdit,
} from '@ansible/automation-content-common';
import {
  defaultSchedule,
  formFor,
  getScheduleMinutes,
  hasScheduleEdit,
  InvalidSetupSettings,
  projectSchedule,
  resolveSetupSchedule,
  scheduleValues,
  type SettingsAdminBinding,
  type SettingsOwnerFactory,
  type SetupProviderBinding,
  type Values,
} from '@ansible/portal-plugin-node';
import { gitBinding } from './git';
import { ociBinding } from './oci';

type Repository = PahScheduleEdit | { name: string };

export const contentManagementSettingsOwner: SettingsOwnerFactory = ({
  config,
  environment,
  field,
}) => {
  const root = config.has('catalog.providers.content')
    ? 'catalog.providers.content'
    : 'catalog.providers.rhaap';
  const provider = `${root}.${environment}`;
  const isLocked = (path: string) => field([path]).locked;
  const git = gitBinding(config, provider, isLocked);
  const oci = ociBinding(config, isLocked);
  const sections = [git.setup, oci.setup];
  const admin: SettingsAdminBinding[] = [git.admin, oci.admin];
  if (config.getOptionalBoolean(pahSettingsEnabledKey)) {
    const repositoriesPath = pahRepositoryPath(root, environment);
    const sync = `${provider}.sync.pahCollections`;
    const enabledPath = `${sync}.enabled`;
    const schedulePath = `${sync}.schedule`;
    const operatorEnabled = config.getOptionalBoolean(enabledPath);
    const form = formFor(
      pahSetupSettings,
      {
        enabled: enabledPath,
        frequency: schedulePath,
        timeout: schedulePath,
        repositories: repositoriesPath,
      },
      {
        enabled: operatorEnabled ?? false,
        ...scheduleValues(config, schedulePath),
        repositories:
          config.getOptionalConfigArray(repositoriesPath)?.map(repository => ({
            name: repository.getString('name'),
            ...(repository.has('schedule') &&
              scheduleValues(repository, 'schedule')),
          })) ?? [],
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
          'Add a PAH repository before enabling sync.',
        );
      }
      return result;
    };
    const pah: SetupProviderBinding = {
      form,
      paths: [sync],
      storage: {
        read: revision => {
          const schedule = revision.pahDefaultSchedule as Values | undefined;
          return {
            ...(revision.pahSyncEnabled !== undefined && {
              enabled: revision.pahSyncEnabled,
            }),
            ...(revision.pah !== undefined && { repositories: revision.pah }),
            ...(schedule && schedule),
          };
        },
        write: stored => ({
          ...(stored.enabled !== undefined && {
            pahSyncEnabled: stored.enabled,
          }),
          ...(stored.repositories !== undefined && {
            pah: stored.repositories,
          }),
          ...(hasScheduleEdit(stored) && {
            pahDefaultSchedule: resolveSetupSchedule(stored, defaultSchedule),
          }),
        }),
      },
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
                  projectSchedule(
                    resolveSetupSchedule(stored, defaultSchedule),
                  ),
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
    sections.unshift(pah);
    admin.push({
      settings: pahRepositorySettings,
      read({ document, effective, field: source }) {
        const active = effective(document);
        return {
          fields: { repositories: source([repositoriesPath]) },
          values: {
            repositories:
              active
                .getOptionalConfigArray(repositoriesPath)
                ?.map(repository => {
                  const sourceConfig = repository.has('schedule')
                    ? repository
                    : active;
                  const path =
                    sourceConfig === repository ? 'schedule' : schedulePath;
                  return {
                    name: repository.getString('name'),
                    frequency: getScheduleMinutes(
                      sourceConfig,
                      `${path}.frequency`,
                    ),
                    timeout: getScheduleMinutes(
                      sourceConfig,
                      `${path}.timeout`,
                    ),
                  };
                }) ?? [],
          },
        };
      },
      update({ document, field: source }, patch) {
        if (source([repositoriesPath]).locked) {
          throw new InvalidSetupSettings(
            'Operator configuration owns the PAH repository list.',
          );
        }
        if (!validPahSchedule(patch)) {
          throw new InvalidSetupSettings(
            'Enter a repository name and a timeout no greater than the sync interval.',
          );
        }
        const { name, frequency, timeout } = patch;
        const previous = (document.pah as Repository[] | undefined) ?? [];
        const edited = { name, frequency, timeout };
        const repositories = previous.some(
          repository => repository.name === name,
        )
          ? previous.map(repository =>
              repository.name === name ? edited : repository,
            )
          : [...previous, edited];
        return { ...document, pah: repositories };
      },
    });
  }
  return {
    id: 'content-management',
    legacyKeys: ['pah', 'pahSyncEnabled', 'pahDefaultSchedule'],
    sections,
    admin,
  };
};
