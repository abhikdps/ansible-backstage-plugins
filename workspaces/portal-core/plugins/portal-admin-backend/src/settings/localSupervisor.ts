import { ConfigSources, FileConfigSource } from '@backstage/config-loader';
import { WinstonLogger } from '@backstage/backend-defaults/rootLogger';
import { withSettingsDatabase } from './bootstrap';
import {
  migrateSettings,
  readLocalRestart,
  rememberVerifiedSignIn,
  restoreVerifiedSignIn,
  transitionLocalRestart,
  type LocalRestart,
} from './store';

interface LocalSupervisor {
  read(): Promise<LocalRestart | undefined>;
  transition(
    restart: LocalRestart,
    next: LocalRestart['state'],
  ): Promise<LocalRestart>;
  rememberSignIn(revision: string): Promise<void>;
  restoreSignIn(): Promise<string>;
}

export async function withLocalSupervisor(
  configPaths: string[],
  run: (supervisor: LocalSupervisor) => Promise<void>,
) {
  const config = await ConfigSources.toConfig(
    ConfigSources.merge(
      configPaths.map(path => FileConfigSource.create({ path })),
    ),
  );
  config.close();
  const logger = WinstonLogger.create({
    meta: { service: 'portal-local-supervisor' },
  });
  await withSettingsDatabase(config, logger, async db => {
    await migrateSettings(db);
    await run({
      read: () => readLocalRestart(db),
      transition: (restart, next) => transitionLocalRestart(db, restart, next),
      rememberSignIn: revision => rememberVerifiedSignIn(db, revision),
      restoreSignIn: () => restoreVerifiedSignIn(db),
    });
  });
}
