import { ConfigReader } from '@backstage/config';
import type { PortalSettingsRegistration } from '@ansible/portal-plugin-node';
import { settingsOwners } from './owners';
import { ConfigSources, FileConfigSource } from '@backstage/config-loader';
import { WinstonLogger } from '@backstage/backend-defaults/rootLogger';
import { withSettingsDatabase } from './bootstrap';
import {
  migrateSettings,
  readLocalRestart,
  readRevision,
  readSelection,
  rememberVerifiedSignIn,
  restoreVerifiedSignIn,
  transitionLocalRestart,
  type LocalRestart,
} from './store';

interface LocalSupervisor {
  read(): Promise<LocalRestart | undefined>;
  frontendConfig(): Promise<Record<string, unknown> | undefined>;
  transition(
    restart: LocalRestart,
    next: LocalRestart['state'],
  ): Promise<LocalRestart>;
  rememberSignIn(revision: string): Promise<void>;
  restoreSignIn(): Promise<string>;
}

export async function withLocalSupervisor(
  configPaths: string[],
  options: { key: Buffer; registration: PortalSettingsRegistration },
  run: (supervisor: LocalSupervisor) => Promise<void>,
) {
  async function readSources() {
    const stream = ConfigSources.merge(
      configPaths.map(path => FileConfigSource.create({ path, watch: false })),
    ).readConfigData();
    try {
      return (await stream.next()).value?.configs ?? [];
    } finally {
      await stream.return();
    }
  }
  const sources = await readSources();
  const config = ConfigReader.fromConfigs(sources);
  const logger = WinstonLogger.create({
    meta: { service: 'portal-local-supervisor' },
  });
  await withSettingsDatabase(config, logger, async db => {
    await migrateSettings(db);
    await run({
      read: () => readLocalRestart(db),
      async frontendConfig() {
        const selection = await readSelection(db);
        const selected = selection.selected_revision;
        if (!selected) return undefined;
        const currentSources = await readSources();
        const environment =
          ConfigReader.fromConfigs(currentSources).getOptionalString(
            'auth.environment',
          ) ?? 'development';
        const saved = await readRevision(
          db,
          selected,
          options.key,
          options.registration.profile?.decodeLegacy,
        );
        if (saved.environment !== environment)
          throw new Error(
            'The selected settings revision uses a different auth environment.',
          );
        const owners = settingsOwners(
          currentSources,
          environment,
          options.registration,
        );
        const data = owners.projectFrontend(saved.document);
        if (!Object.keys(data).length) return undefined;
        return {
          ...data,
          ansible: {
            ...(data.ansible as object),
            portal: { settings: { projectedRevision: selected } },
          },
        };
      },
      transition: (restart, next) => transitionLocalRestart(db, restart, next),
      rememberSignIn: revision => rememberVerifiedSignIn(db, revision),
      restoreSignIn: () => restoreVerifiedSignIn(db),
    });
  });
}
