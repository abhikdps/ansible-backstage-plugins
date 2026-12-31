/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigReader } from '@backstage/config';
import { mockServices } from '@backstage/backend-test-utils';
import { withSettingsDatabase } from './bootstrap';
import { reconcileRollout } from './rollout';
import {
  canBootRevision,
  readRollout,
  type RolloutTarget,
} from './rolloutStore';
import {
  migrateSettings,
  readRevision,
  readSelection,
  saveAdminRevision,
  saveSetupRevision,
} from './store';

it('authorizes old boots, resumes a candidate that is already ready, and recovers a failed rollout', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'portal-deployment-rollout-'));
  try {
    await writeFile(join(directory, 'portal-admin.sqlite'), '', {
      mode: 0o600,
    });
    const config = new ConfigReader({
      backend: {
        database: {
          client: 'better-sqlite3',
          connection: ':memory:',
          plugin: {
            'portal-admin': {
              connection: { directory, filename: 'portal-admin.sqlite' },
            },
          },
        },
      },
    });
    await withSettingsDatabase(config, mockServices.logger.mock(), async db => {
      await migrateSettings(db);
      const key = randomBytes(32);
      const initial = await db.transaction(transaction =>
        saveSetupRevision(
          transaction,
          'development',
          { version: 2 },
          key,
          true,
        ),
      );
      expect(canBootRevision(await readRollout(db), initial)).toBe(false);
      const interrupted = new AbortController();
      let running: RolloutTarget = { mode: 'setup', revision: null };
      const ready = async (target: RolloutTarget) =>
        running.mode === target.mode && running.revision === target.revision;
      const activate = jest.fn(async (target: RolloutTarget) => {
        expect(canBootRevision(await readRollout(db), initial)).toBe(true);
        running = target;
        interrupted.abort(new Error('Worker interrupted'));
      });
      await expect(
        reconcileRollout({
          db,
          timeout: 1000,
          signal: interrupted.signal,
          ready,
          activate,
        }),
      ).rejects.toThrow('Worker interrupted');
      expect((await readRollout(db))?.state).toBe('deploying');
      await reconcileRollout({
        db,
        timeout: 1000,
        signal: new AbortController().signal,
        ready,
        activate,
      });
      expect(activate).toHaveBeenCalledTimes(1);
      expect((await readSelection(db)).verified_revision).toBe(initial);

      const failed = await db.transaction(transaction =>
        saveAdminRevision(
          transaction,
          initial,
          'development',
          { version: 2 },
          key,
          false,
          undefined,
          { previous: running, requiresSignIn: false },
        ),
      );
      const queued = await readRollout(db);
      expect(canBootRevision(queued, initial)).toBe(true);
      expect(canBootRevision(queued, failed)).toBe(false);
      let attempts = 0;
      await reconcileRollout({
        db,
        timeout: 1000,
        signal: new AbortController().signal,
        ready,
        async activate(target) {
          attempts++;
          if (target.revision === failed) {
            running = { mode: 'setup', revision: null };
            throw new Error('Deployment failed');
          }
          running = target;
        },
      });
      expect(attempts).toBe(2);
      expect(await readRollout(db)).toMatchObject({
        state: 'rolled-back',
        candidate: failed,
        active_revision: initial,
      });
      expect(await readSelection(db)).toMatchObject({
        selected_revision: initial,
        verified_revision: initial,
      });
      expect((await readRevision(db, failed, key)).document).toEqual({
        version: 2,
      });
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
