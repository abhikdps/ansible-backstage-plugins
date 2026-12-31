import type {
  SettingsRevision,
  SetupProfile,
  Values,
} from '@ansible/portal-plugin-node';
import type { AdminSettingsRestart } from '@ansible/portal-extension-common';
import { randomUUID } from 'node:crypto';
import type { DatabaseService } from '@backstage/backend-plugin-api';
import { decryptSettings, encryptSettings } from './crypto';
import {
  recoveryTarget,
  createRolloutStore,
  dropRolloutStore,
  queueRollout,
  transitionRollout,
  type RolloutState,
  type RolloutTarget,
} from './rolloutStore';

export type SettingsDb = Awaited<ReturnType<DatabaseService['getClient']>>;
export type SettingsDocument = SettingsRevision;

const revisions = 'portal_config_revisions';
const selection = 'portal_config_selection';
const audit = 'portal_config_audit';

type SettingsChange = {
  actor: string;
  action: string;
  sections?: readonly string[];
};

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
  const auditMigration = '003_settings_audit';
  const rolloutMigration = '004_settings_rollout';
  await db.migrate.latest({
    tableName: 'portal_settings_migrations',
    migrationSource: {
      getMigrations: async () => [
        migration,
        restartMigration,
        auditMigration,
        rolloutMigration,
      ],
      getMigrationName: name => String(name),
      getMigration: async name => {
        if (name === rolloutMigration)
          return { up: createRolloutStore, down: dropRolloutStore };
        if (name === auditMigration) {
          return {
            async up(client: SettingsDb) {
              await client.schema.createTable(audit, table => {
                table.string('id').primary();
                table.text('actor').notNullable();
                table.string('action').notNullable();
                table.text('sections').notNullable();
                table.string('previous_revision');
                table.string('selected_revision');
                table.bigInteger('created_at').notNullable();
              });
            },
            async down(client: SettingsDb) {
              await client.schema.dropTable(audit);
            },
          };
        }
        return name === restartMigration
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
            };
      },
    },
  });
}

async function auditChange(
  transaction: SettingsDb,
  change: SettingsChange,
  previous: string | null,
  selected: string | null,
) {
  await transaction(audit).insert({
    id: randomUUID(),
    actor: change.actor,
    action: change.action,
    sections: JSON.stringify(change.sections ?? []),
    previous_revision: previous,
    selected_revision: selected,
    created_at: Date.now(),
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

export async function readRevision(
  db: SettingsDb,
  id: string,
  key: Buffer,
  decodeLegacy?: SetupProfile['decodeLegacy'],
) {
  const row = await db<Revision>(revisions).where({ id }).first();
  if (!row) {
    throw new Error('The selected portal settings revision is missing.');
  }
  const payload: Values = JSON.parse(
    decryptSettings(key, id, row.encrypted_config),
  );
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Unsupported portal settings revision format.');
  }
  const document =
    'version' in payload
      ? payload
      : decodeLegacy && { ...decodeLegacy(payload), version: 2 };
  if (document?.version !== 2) {
    throw new Error('Unsupported portal settings revision format.');
  }
  return {
    environment: row.environment,
    document: document as SettingsRevision,
  };
}

export async function saveSetupRevision(
  transaction: SettingsDb,
  environment: string,
  document: SettingsRevision,
  key: Buffer,
  rollout = false,
) {
  const id = randomUUID();
  await transaction(revisions).insert({
    id,
    environment,
    encrypted_config: encryptSettings(key, id, JSON.stringify(document)),
    created_at: Date.now(),
  });
  const updated = await transaction(selection)
    .where({ id: 1, mode: 'setup' })
    .whereNull('selected_revision')
    .update({ mode: 'revision', selected_revision: id });
  if (updated !== 1) {
    throw new SettingsConflict('Setup already has a saved revision.');
  }
  if (
    rollout &&
    !(await queueRollout(
      transaction,
      id,
      { mode: 'setup', revision: null },
      true,
    ))
  ) {
    throw new SettingsConflict('A deployment rollout is already pending.');
  }
  return id;
}

export async function saveAdminRevision(
  transaction: SettingsDb,
  expected: string | null,
  environment: string,
  document: SettingsDocument,
  key: Buffer,
  restart = false,
  change?: SettingsChange,
  rollout?: { previous: RolloutTarget; requiresSignIn: boolean },
) {
  const id = randomUUID();
  await transaction(revisions).insert({
    id,
    environment,
    encrypted_config: encryptSettings(key, id, JSON.stringify(document)),
    created_at: Date.now(),
  });
  const available = transaction(selection).where({ id: 1 });
  if (expected === null) {
    available.whereNull('selected_revision').whereIn('mode', ['file', 'setup']);
  } else {
    available.where({ mode: 'revision', selected_revision: expected });
  }
  available.andWhere(builder =>
    builder
      .whereNull('restart_state')
      .orWhereNotIn('restart_state', pendingRestartStates),
  );
  if (restart) available.andWhere('verified_revision', expected);
  const updated = await available.update({
    mode: 'revision',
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
  if (
    rollout &&
    !(await queueRollout(
      transaction,
      id,
      rollout.previous,
      rollout.requiresSignIn,
    ))
  ) {
    throw new SettingsConflict(
      'The running deployment changed. Refresh before saving.',
    );
  }
  if (change) await auditChange(transaction, change, expected, id);
  return id;
}

export async function finishDeploymentRollout(
  db: SettingsDb,
  rollout: RolloutState,
  success: boolean,
) {
  const target: RolloutTarget = success
    ? { mode: 'revision', revision: rollout.candidate }
    : recoveryTarget(rollout);
  await db.transaction(async transaction => {
    if (
      !(await transitionRollout(
        transaction,
        rollout,
        success ? 'applied' : 'rolled-back',
      ))
    ) {
      throw new SettingsConflict('The rollout lease or candidate changed.');
    }
    const updated = await transaction(selection)
      .where({ id: 1, mode: 'revision', selected_revision: rollout.candidate })
      .update({
        mode: target.mode,
        selected_revision: target.revision,
        verified_revision: target.revision,
      });
    if (updated !== 1)
      throw new SettingsConflict('The rollout revision is no longer selected.');
    await auditChange(
      transaction,
      {
        actor: 'deployment-worker',
        action: success ? 'rollout.applied' : 'rollout.rolled-back',
      },
      success ? rollout.previous_revision : rollout.candidate,
      target.revision,
    );
  });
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

export async function restoreVerifiedSignIn(
  db: SettingsDb,
  actor = 'local-supervisor',
) {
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
        'There is no earlier revision with a verified sign-in.',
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
    await auditChange(
      transaction,
      { actor, action: 'recover.verified-sign-in' },
      state.selected_revision,
      state.oauth_verified_revision,
    );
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
  options?: {
    actor?: string;
    verifyEnrollment?: (transaction: SettingsDb) => Promise<void>;
  },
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
        'A complete operator-file configuration is required.',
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
    if (action === 'reopen-setup') {
      if (!options?.verifyEnrollment)
        throw new SettingsConflict(
          'Provide a fresh setup enrollment credential.',
        );
      await options.verifyEnrollment(transaction);
    }
    const selected = action === 'last-good' ? state.verified_revision : null;
    const updated = await transaction(selection)
      .where({ id: 1, selected_revision: state.selected_revision })
      .update({
        mode: modes[action],
        selected_revision: selected,
        restart_state: null,
      });
    if (updated !== 1)
      throw new SettingsConflict(
        'The settings selection changed during recovery.',
      );
    await auditChange(
      transaction,
      {
        actor: options?.actor ?? 'local-operator',
        action: `recover.${action}`,
      },
      state.selected_revision,
      selected,
    );
    return { mode: modes[action], revision: selected };
  });
}
