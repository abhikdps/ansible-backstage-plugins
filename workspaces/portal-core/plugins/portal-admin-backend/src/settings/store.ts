import type { AapSetupConnection } from '@ansible/aap-common';
import type { PahScheduleEdit } from '@ansible/automation-content-common';
import type { AdminSettingsRestart } from '@ansible/portal-extension-common';
import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '@backstage/backend-plugin-api';
import { decryptSettings, encryptSettings } from './crypto';

export type SettingsDb = Awaited<ReturnType<DatabaseService['getClient']>>;
export type AapSettings = AapSetupConnection;
export type SettingsDocument = {
  version: 2;
  aap: AapSettings;
  identity?: { orgs: string[]; multiOrgEnabled: boolean };
  pah?: (PahScheduleEdit | { name: string })[];
  pahSyncEnabled?: boolean;
  pahDefaultSchedule?: Omit<PahScheduleEdit, 'name'>;
  setupContributions?: Record<
    string,
    { version: number; values: Record<string, unknown> }
  >;
};

const revisions = 'portal_config_revisions';
const selection = 'portal_config_selection';

export type SettingsSelection = {
  mode: 'setup' | 'revision' | 'file';
  selected_revision: string | null;
  verified_revision: string | null;
};

const initialSelection: SettingsSelection = {
  mode: 'setup',
  selected_revision: null,
  verified_revision: null,
};

export type LocalRestart = AdminSettingsRestart & {
  previousRevision: string;
  startAfter: number;
};

type RestartColumns = {
  restart_revision: string | null;
  restart_previous_revision: string | null;
  restart_state: LocalRestart['state'] | null;
  restart_after: number | null;
};

const pendingRestartStates = ['queued', 'starting', 'restoring'];

type Revision = { id: string; environment: string; encrypted_config: string };

export class SettingsConflict extends Error {}

export async function migrateSettings(db: SettingsDb) {
  const migration = '001_create_portal_settings_revisions';
  const restartMigration = '002_local_settings_restart';
  await db.migrate.latest({
    tableName: 'portal_settings_migrations',
    migrationSource: {
      getMigrations: async () => [migration, restartMigration],
      getMigrationName: name => String(name),
      getMigration: async name =>
        name === restartMigration
          ? {
              async up(client: SettingsDb) {
                await client.schema.alterTable(selection, table => {
                  table.string('restart_revision');
                  table.string('restart_previous_revision');
                  table.string('restart_state');
                  table.bigInteger('restart_after');
                  table.string('oauth_verified_revision');
                });
              },
              async down(client: SettingsDb) {
                await client.schema.alterTable(selection, table => {
                  table.dropColumns(
                    'restart_revision',
                    'restart_previous_revision',
                    'restart_state',
                    'restart_after',
                    'oauth_verified_revision',
                  );
                });
              },
            }
          : {
              async up(client: SettingsDb) {
                await client.schema.createTable(revisions, table => {
                  table.string('id').primary();
                  table.string('environment').notNullable();
                  table.text('encrypted_config').notNullable();
                  table.bigInteger('created_at').notNullable();
                });
                await client.schema.createTable(selection, table => {
                  table.integer('id').primary();
                  table.string('mode').notNullable();
                  table
                    .string('selected_revision')
                    .references('id')
                    .inTable(revisions);
                  table
                    .string('verified_revision')
                    .references('id')
                    .inTable(revisions);
                });
                await client(selection).insert({ id: 1, ...initialSelection });
              },
              async down(client: SettingsDb) {
                await client.schema.dropTable(selection);
                await client.schema.dropTable(revisions);
              },
            },
    },
  });
}

export async function readSelection(
  db: SettingsDb,
): Promise<SettingsSelection> {
  if (!(await db.schema.hasTable(selection))) {
    return initialSelection;
  }
  const state = await db<SettingsSelection>(selection)
    .where('id', 1)
    .first('mode', 'selected_revision', 'verified_revision');
  if (
    !state ||
    !['setup', 'revision', 'file'].includes(state.mode) ||
    (state.mode === 'revision') !== Boolean(state.selected_revision)
  ) {
    throw new Error('Portal settings selection is missing or invalid.');
  }
  return state;
}

export async function readRevision(db: SettingsDb, id: string, key: Buffer) {
  const row = await db<Revision>(revisions).where({ id }).first();
  if (!row) {
    throw new Error('The selected portal settings revision is missing.');
  }
  const payload: AapSettings | SettingsDocument = JSON.parse(
    decryptSettings(key, id, row.encrypted_config),
  );
  const document: SettingsDocument =
    'version' in payload ? payload : { version: 2, aap: payload };
  if (document.version !== 2) {
    throw new Error('Unsupported portal settings revision format.');
  }
  return { environment: row.environment, document };
}

export async function saveSetupRevision(
  transaction: SettingsDb,
  environment: string,
  settings: AapSettings,
  key: Buffer,
  identity?: SettingsDocument['identity'],
  contributions?: Pick<
    SettingsDocument,
    'pah' | 'pahSyncEnabled' | 'pahDefaultSchedule' | 'setupContributions'
  >,
) {
  const id = randomUUID();
  await transaction(revisions).insert({
    id,
    environment,
    encrypted_config: encryptSettings(
      key,
      id,
      JSON.stringify({ version: 2, aap: settings, identity, ...contributions }),
    ),
    created_at: Date.now(),
  });
  const updated = await transaction(selection)
    .where({ id: 1, mode: 'setup' })
    .whereNull('selected_revision')
    .update({ mode: 'revision', selected_revision: id });
  if (updated !== 1) {
    throw new SettingsConflict('Setup already has a saved revision.');
  }
  return id;
}

export async function saveAdminRevision(
  transaction: SettingsDb,
  expected: string,
  environment: string,
  document: SettingsDocument,
  key: Buffer,
  restart = false,
) {
  const id = randomUUID();
  await transaction(revisions).insert({
    id,
    environment,
    encrypted_config: encryptSettings(key, id, JSON.stringify(document)),
    created_at: Date.now(),
  });
  const available = transaction(selection)
    .where({ id: 1, mode: 'revision', selected_revision: expected })
    .andWhere(builder =>
      builder
        .whereNull('restart_state')
        .orWhereNotIn('restart_state', pendingRestartStates),
    );
  if (restart) available.andWhere('verified_revision', expected);
  const updated = await available.update({
    selected_revision: id,
    ...(restart && {
      restart_revision: id,
      restart_previous_revision: expected,
      restart_state: 'queued',
      // Let the save response reach the browser before the supervisor stops this process.
      restart_after: Date.now() + 2000,
    }),
  });
  if (updated !== 1) {
    throw new SettingsConflict('Settings changed. Reload before saving.');
  }
  return id;
}

export async function readLocalRestart(
  db: SettingsDb,
): Promise<LocalRestart | undefined> {
  const row = await db<RestartColumns>(selection)
    .where('id', 1)
    .first(
      'restart_revision',
      'restart_previous_revision',
      'restart_state',
      'restart_after',
    );
  if (
    !row?.restart_revision ||
    !row.restart_previous_revision ||
    !row.restart_state
  )
    return undefined;
  return {
    revision: row.restart_revision,
    previousRevision: row.restart_previous_revision,
    state: row.restart_state,
    startAfter: Number(row.restart_after),
  };
}

export function isLocalRestartPending(restart?: LocalRestart) {
  return !!restart && pendingRestartStates.includes(restart.state);
}

const restartTransitions: Partial<
  Record<LocalRestart['state'], LocalRestart['state'][]>
> = {
  queued: ['starting'],
  starting: ['applied', 'restoring'],
  restoring: ['rolled-back', 'failed'],
};

export async function transitionLocalRestart(
  db: SettingsDb,
  restart: LocalRestart,
  next: LocalRestart['state'],
): Promise<LocalRestart> {
  if (!restartTransitions[restart.state]?.includes(next)) {
    throw new SettingsConflict('Invalid local restart transition.');
  }
  const current =
    restart.state === 'restoring' ? restart.previousRevision : restart.revision;
  const request = db(selection).where({
    id: 1,
    mode: 'revision',
    selected_revision: current,
    restart_revision: restart.revision,
    restart_state: restart.state,
  });
  if (next === 'applied' || next === 'rolled-back')
    request.andWhere('verified_revision', current);
  const updated = await request.update({
    restart_state: next,
    ...(next === 'restoring' && {
      selected_revision: restart.previousRevision,
    }),
  });
  if (updated !== 1)
    throw new SettingsConflict('The local restart selection changed.');
  return { ...restart, state: next };
}

export async function rememberVerifiedSignIn(db: SettingsDb, revision: string) {
  await db(selection)
    .where({ id: 1, mode: 'revision', verified_revision: revision })
    .update({ oauth_verified_revision: revision });
}

export async function restoreVerifiedSignIn(db: SettingsDb) {
  return db.transaction(async transaction => {
    const state = await transaction(selection)
      .where({ id: 1 })
      .first('mode', 'selected_revision', 'oauth_verified_revision');
    if (
      state?.mode !== 'revision' ||
      !state.oauth_verified_revision ||
      state.oauth_verified_revision === state.selected_revision
    ) {
      throw new SettingsConflict(
        'There is no earlier revision with a verified AAP sign-in.',
      );
    }
    const updated = await transaction(selection)
      .where({ id: 1, selected_revision: state.selected_revision })
      .update({
        selected_revision: state.oauth_verified_revision,
        restart_state: null,
      });
    if (updated !== 1)
      throw new SettingsConflict('The local restart selection changed.');
    return state.oauth_verified_revision as string;
  });
}

export async function verifyRevision(db: SettingsDb, id: string) {
  const updated = await db(selection)
    .where({ id: 1, mode: 'revision', selected_revision: id })
    .update({ verified_revision: id });
  if (updated !== 1) {
    throw new SettingsConflict(
      'The portal settings selection changed during startup.',
    );
  }
}

export async function recoverSettings(
  db: SettingsDb,
  action: 'last-good' | 'file' | 'reopen-setup',
  hasFileBaseline: boolean,
) {
  const modes = {
    'last-good': 'revision',
    file: 'file',
    'reopen-setup': 'setup',
  } as const;
  return db.transaction(async transaction => {
    const state = await readSelection(transaction);
    if (!state.selected_revision) {
      throw new SettingsConflict(
        'There is no selected revision to recover from.',
      );
    }
    if (
      action === 'last-good' &&
      (!state.verified_revision ||
        state.verified_revision === state.selected_revision)
    ) {
      throw new SettingsConflict('There is no earlier verified revision.');
    }
    if (action === 'file' && !hasFileBaseline) {
      throw new SettingsConflict(
        'A complete operator-file AAP configuration is required.',
      );
    }
    if (
      action === 'reopen-setup' &&
      (state.verified_revision || hasFileBaseline)
    ) {
      throw new SettingsConflict(
        'Restore the verified revision or operator-file configuration.',
      );
    }
    await transaction(selection)
      .where({ id: 1, selected_revision: state.selected_revision })
      .update({
        mode: modes[action],
        selected_revision:
          action === 'last-good' ? state.verified_revision : null,
        restart_state: null,
      });
  });
}
