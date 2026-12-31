import type { Config } from '@backstage/config';
import type { SettingsDb } from './store';

const tableName = 'portal_config_rollout';

export type RolloutTarget = {
  mode: 'setup' | 'file' | 'revision';
  revision: string | null;
};

export type RolloutState = {
  id: number;
  state:
    | 'idle'
    | 'queued'
    | 'deploying'
    | 'restoring'
    | 'applied'
    | 'rolled-back'
    | 'failed';
  candidate: string | null;
  active_mode: RolloutTarget['mode'] | null;
  active_revision: string | null;
  previous_mode: RolloutTarget['mode'] | null;
  previous_revision: string | null;
  requires_sign_in: boolean;
  lease: string | null;
  lease_expires: number | string | null;
};

export function rolloutEnabled(config: Config) {
  return (
    config.getOptionalBoolean('ansible.portal.settings.rollout.enabled') ===
    true
  );
}

export async function createRolloutStore(db: SettingsDb) {
  await db.schema.createTable(tableName, table => {
    table.integer('id').primary();
    table.string('state').notNullable();
    table.string('candidate');
    table.string('active_mode');
    table.string('active_revision');
    table.string('previous_mode');
    table.string('previous_revision');
    table.boolean('requires_sign_in').notNullable().defaultTo(false);
    table.string('lease');
    table.bigInteger('lease_expires');
  });
  await db(tableName).insert({ id: 1, state: 'idle' });
}

export async function dropRolloutStore(db: SettingsDb) {
  await db.schema.dropTable(tableName);
}

export async function readRollout(db: SettingsDb) {
  if (!(await db.schema.hasTable(tableName))) return undefined;
  return db<RolloutState>(tableName).where({ id: 1 }).first();
}

export function recoveryTarget(row: RolloutState): RolloutTarget {
  if (!row.previous_mode)
    throw new Error('The deployment has no recorded recovery target.');
  return { mode: row.previous_mode, revision: row.previous_revision };
}

export function rolloutPending(row?: RolloutState) {
  return (
    !!row && ['queued', 'deploying', 'restoring', 'failed'].includes(row.state)
  );
}

export function canBootRevision(
  row: RolloutState | undefined,
  revision: string,
) {
  return (
    row?.active_revision === revision ||
    (row?.state === 'restoring' && row.previous_revision === revision) ||
    (row?.state === 'deploying' && row.candidate === revision)
  );
}

export async function queueRollout(
  db: SettingsDb,
  candidate: string,
  previous: RolloutTarget,
  requiresSignIn: boolean,
) {
  const current = await readRollout(db);
  if (
    !current ||
    rolloutPending(current) ||
    (current.active_mode &&
      (current.active_mode !== previous.mode ||
        current.active_revision !== previous.revision))
  )
    return false;
  return (
    (await db<RolloutState>(tableName)
      .where({ id: 1, state: current.state, candidate: current.candidate })
      .update({
        state: 'queued',
        candidate,
        active_mode: previous.mode,
        active_revision: previous.revision,
        previous_mode: previous.mode,
        previous_revision: previous.revision,
        requires_sign_in: requiresSignIn,
      })) === 1
  );
}

export async function claimRollout(
  db: SettingsDb,
  lease: string,
  now: number,
  expires: number,
  rollback = false,
) {
  return (
    (await db<RolloutState>(tableName)
      .where({ id: 1 })
      .whereIn('state', [
        'queued',
        'deploying',
        'restoring',
        'failed',
        ...(rollback ? ['applied'] : []),
      ])
      .andWhere(query =>
        query.whereNull('lease').orWhere('lease_expires', '<=', now),
      )
      .update({ lease, lease_expires: expires })) === 1
  );
}

export async function releaseRollout(db: SettingsDb, lease: string) {
  await db<RolloutState>(tableName)
    .where({ id: 1, lease })
    .update({ lease: null, lease_expires: null });
}

export async function transitionRollout(
  db: SettingsDb,
  current: RolloutState,
  next: RolloutState['state'],
) {
  return (
    (await db<RolloutState>(tableName)
      .where({
        id: 1,
        state: current.state,
        lease: current.lease,
        candidate: current.candidate,
      })
      .where('lease_expires', '>', Date.now())
      .update({
        state: next,
        ...(next === 'applied' && {
          active_mode: 'revision',
          active_revision: current.candidate,
        }),
        ...(next === 'rolled-back' && {
          active_mode: current.previous_mode,
          active_revision: current.previous_revision,
        }),
      })) === 1
  );
}
