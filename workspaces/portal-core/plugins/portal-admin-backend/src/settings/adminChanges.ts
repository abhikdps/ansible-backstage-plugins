import { isDeepStrictEqual } from 'node:util';
import type { AdminSettingsApply } from '@ansible/portal-extension-common';
import type { SetupProfile, Values } from '@ansible/portal-plugin-node';
import type { settingsOwners } from './owners';
import {
  readRollout,
  rolloutPending,
  type RolloutTarget,
} from './rolloutStore';
import {
  isLocalRestartPending,
  readLocalRestart,
  readRevision,
  readSelection,
  saveAdminRevision,
  SettingsConflict,
  type SettingsDb,
} from './store';

type Owners = ReturnType<typeof settingsOwners>;
export type AdminChange = {
  binding: NonNullable<ReturnType<Owners['admin']['get']>>;
} & (
  | { patch: Values; clear?: never }
  | { patch?: never; clear: readonly string[] }
);

export function createAdminChanges({
  db,
  owners,
  key,
  environment,
  decodeLegacy,
  localRestart,
  fileBaseline,
  deployment,
  readSignInReady,
}: {
  db: SettingsDb;
  owners: Owners;
  key: Buffer;
  environment: string;
  decodeLegacy?: SetupProfile['decodeLegacy'];
  localRestart?: boolean;
  fileBaseline?: boolean;
  deployment?: RolloutTarget;
  readSignInReady?: () => Promise<boolean | undefined>;
}) {
  async function load() {
    const state = await readSelection(db);
    const restart = await readLocalRestart(db);
    const revision = state.selected_revision;
    if (!revision && !fileBaseline) {
      throw new SettingsConflict(
        'Complete Portal setup before managing settings.',
      );
    }
    const expected = revision
      ? await readRevision(db, revision, key, decodeLegacy)
      : undefined;
    if (expected && expected.environment !== environment) {
      throw new SettingsConflict(
        'The selected settings belong to another authentication environment.',
      );
    }
    return {
      state,
      restart,
      rollout: deployment ? await readRollout(db) : undefined,
      document: expected?.document ?? { version: 2 as const },
    };
  }

  async function prepare(
    snapshot: Awaited<ReturnType<typeof load>>,
    changes: AdminChange[],
  ) {
    if (
      isLocalRestartPending(snapshot.restart) ||
      rolloutPending(snapshot.rollout)
    ) {
      throw new SettingsConflict(
        'The Portal is applying settings. Wait for the restart to finish.',
      );
    }
    const { document } = snapshot;
    const context = {
      document,
      field: owners.field,
      effective: owners.effective,
    };
    let candidate = document;
    const changed: AdminChange[] = [];
    for (const change of changes) {
      const updated = change.clear
        ? owners.clearAdmin(change.binding, candidate, change.clear)
        : owners.updateAdmin(change.binding, candidate, change.patch);
      if (!isDeepStrictEqual(candidate, updated)) changed.push(change);
      candidate = updated;
    }
    const automatic =
      changed.length > 0 &&
      (!!deployment ||
        (!!localRestart &&
          changed.some(change => change.binding.automaticRestart)));
    if (
      changed.length &&
      snapshot.rollout?.state === 'applied' &&
      snapshot.rollout.requires_sign_in &&
      (deployment?.revision !== snapshot.rollout.candidate ||
        (await readSignInReady?.()) !== true)
    ) {
      throw new SettingsConflict(
        'Complete administrator sign-in or roll back the deployment before saving more settings.',
      );
    }
    if (
      automatic &&
      !deployment &&
      snapshot.state.verified_revision !== snapshot.state.selected_revision
    ) {
      throw new SettingsConflict(
        'Restart to apply the existing pending settings before saving this change.',
      );
    }
    let requiresSignIn = false;
    for (const { binding, patch } of changed) {
      await binding.validateChange?.(context, candidate, patch ?? {});
      const restart = await binding.automaticRestart?.(
        context,
        candidate,
        patch ?? {},
      );
      requiresSignIn ||=
        restart?.mode === 'automatic-restart' &&
        restart.requiresSignIn === true;
    }
    const apply: AdminSettingsApply = automatic
      ? { mode: 'automatic-restart', requiresSignIn }
      : { mode: changed.length ? 'manual-restart' : 'none' };
    return { apply, candidate, changed, requiresSignIn };
  }

  async function save(
    snapshot: Awaited<ReturnType<typeof load>>,
    prepared: Awaited<ReturnType<typeof prepare>>,
    restartConfirmed: boolean,
    actor: string,
    action: string,
  ) {
    const expected = snapshot.state.selected_revision;
    const automatic = prepared.apply.mode === 'automatic-restart';
    if (!prepared.changed.length) {
      return {
        revision: expected,
        pendingRestart:
          expected !== null && snapshot.state.verified_revision !== expected,
      };
    }
    if (automatic !== restartConfirmed) {
      throw new SettingsConflict(
        automatic
          ? 'Confirm the automatic restart before saving these settings.'
          : 'Automatic restart is unavailable for this edit.',
      );
    }
    const revision = await db.transaction(transaction =>
      saveAdminRevision(
        transaction,
        expected,
        environment,
        prepared.candidate,
        key,
        automatic && !deployment,
        {
          actor,
          action,
          sections: prepared.changed.map(change => change.binding.settings.id),
        },
        deployment && {
          previous: deployment,
          requiresSignIn: prepared.requiresSignIn,
        },
      ),
    );
    return {
      revision,
      pendingRestart: true,
      ...(automatic && { restart: { revision, state: 'queued' as const } }),
    };
  }

  return { load, prepare, save };
}
