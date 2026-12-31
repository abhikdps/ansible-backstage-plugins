import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ConfigSources } from '@backstage/config-loader';
import { WinstonLogger } from '@backstage/backend-defaults/rootLogger';
import type { PortalSettingsRegistration } from '@ansible/portal-plugin-node';
import { loadSettingsCatalog } from './catalog';
import { portalSettingsEnabled, withSettingsDatabase } from './bootstrap';
import { projectPortalSettings } from './project';
import {
  recoveryTarget,
  claimRollout,
  readRollout,
  releaseRollout,
  rolloutEnabled,
  transitionRollout,
  type RolloutState,
  type RolloutTarget,
} from './rolloutStore';
import {
  finishDeploymentRollout,
  migrateSettings,
  type SettingsDb,
} from './store';

const runAdapter = promisify(execFile);

export async function reconcileRollout(options: {
  db: SettingsDb;
  timeout: number;
  signal: AbortSignal;
  ready(target: RolloutTarget): Promise<boolean>;
  activate(target: RolloutTarget): Promise<void>;
  rollback?: boolean;
}) {
  const { db, timeout, signal, ready, activate } = options;
  const lease = randomUUID();
  const now = Date.now();
  if (
    !(await claimRollout(
      db,
      lease,
      now,
      now + timeout * 4 + 30000,
      options.rollback,
    ))
  )
    return readRollout(db);

  async function move(state: RolloutState, next: RolloutState['state']) {
    if (!(await transitionRollout(db, state, next)))
      throw new Error('The deployment no longer holds the rollout lease.');
    return { ...state, state: next };
  }

  async function reach(target: RolloutTarget) {
    signal.throwIfAborted();
    if (await ready(target)) return;
    await activate(target);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (await ready(target)) return;
      await delay(500, undefined, { signal });
    }
    throw new Error(
      'The deployment did not report the requested ready revision.',
    );
  }

  try {
    let row = await readRollout(db);
    if (!row?.candidate || row.lease !== lease)
      throw new Error('The rollout request is missing.');
    if (options.rollback || row.state === 'failed')
      row = await move(row, 'restoring');
    if (row.state === 'queued') row = await move(row, 'deploying');
    if (row.state === 'deploying') {
      try {
        await reach({ mode: 'revision', revision: row.candidate });
        await finishDeploymentRollout(db, row, true);
        return readRollout(db);
      } catch {
        signal.throwIfAborted();
        row = await move(row, 'restoring');
      }
    }
    try {
      await reach(recoveryTarget(row));
      await finishDeploymentRollout(db, row, false);
    } catch {
      signal.throwIfAborted();
      await move(row, 'failed');
    }
    return readRollout(db);
  } finally {
    await releaseRollout(db, lease);
  }
}

function deploymentReadiness(baseUrl: string) {
  const url = new URL(baseUrl);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['127.0.0.1', '[::1]'].includes(url.hostname)
      ))
  ) {
    throw new Error(
      'Use an HTTPS deployment readiness origin or an HTTP loopback origin.',
    );
  }
  return async (target: RolloutTarget) => {
    try {
      const check = await fetch(
        new URL('/.backstage/health/v1/readiness', url),
        { redirect: 'error', signal: AbortSignal.timeout(2500) },
      );
      await check.body?.cancel();
      if (!check.ok) return false;
      const response = await fetch(
        new URL('/api/portal-admin/rollout/ready', url),
        { redirect: 'error', signal: AbortSignal.timeout(2500) },
      );
      if (!response.ok) {
        await response.body?.cancel();
        return false;
      }
      const state = await response.json();
      return (
        state.ready === true &&
        state.mode === target.mode &&
        state.revision === target.revision
      );
    } catch {
      return false;
    }
  };
}

export async function runDeploymentRollout(
  action: string,
  registration: PortalSettingsRegistration | undefined = loadSettingsCatalog(),
) {
  if (!registration?.profile)
    throw new Error('Configure the deployment settings contributor catalog.');
  if (action !== 'status' && action !== 'reconcile' && action !== 'rollback')
    throw new Error(
      'Use portal-settings-rollout status, reconcile, or rollback.',
    );
  const config = await ConfigSources.toConfig(
    ConfigSources.default({ watch: false }),
  );
  config.close();
  if (!portalSettingsEnabled(config) || !rolloutEnabled(config))
    throw new Error('Enable deployment-owned Portal settings rollout first.');
  const logger = WinstonLogger.create({
    meta: { service: 'portal-settings-rollout' },
  });
  return withSettingsDatabase(config, logger, async db => {
    await migrateSettings(db);
    if (action === 'status') return readRollout(db);
    const adapter = process.env.PORTAL_ROLLOUT_ADAPTER;
    const directory = process.env.PORTAL_ROLLOUT_DIRECTORY;
    const timeout = Number(process.env.PORTAL_ROLLOUT_TIMEOUT_MS ?? 180000);
    if (
      !adapter ||
      !isAbsolute(adapter) ||
      !directory ||
      !isAbsolute(directory) ||
      !Number.isSafeInteger(timeout) ||
      timeout < 1000 ||
      timeout > 1800000
    ) {
      throw new Error(
        'Configure an absolute rollout adapter and private projection directory.',
      );
    }
    const info = await lstat(directory);
    if (
      !info.isDirectory() ||
      (info.mode & 0o077) !== 0 ||
      info.uid !== process.getuid?.()
    ) {
      throw new Error(
        'Use a private projection directory owned by the rollout worker.',
      );
    }
    const interruption = new AbortController();
    const interrupt = () =>
      interruption.abort(
        new Error('The rollout was interrupted. Run reconciliation again.'),
      );
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    const adapterEnv = { ...process.env };
    delete adapterEnv.BACKEND_SECRET;
    try {
      return await reconcileRollout({
        db,
        timeout,
        signal: interruption.signal,
        rollback: action === 'rollback',
        ready: deploymentReadiness(
          process.env.PORTAL_ROLLOUT_READINESS_URL ??
            config.getString('backend.baseUrl'),
        ),
        async activate(target) {
          let file = '';
          if (target.mode === 'revision') {
            if (!target.revision || !/^[a-f0-9-]{36}$/i.test(target.revision))
              throw new Error('Invalid deployment revision.');
            file = join(directory, `${target.revision}.json`);
            await projectPortalSettings(registration, {
              output: file,
              revision: target.revision,
            });
          }
          await runAdapter(
            adapter,
            [target.mode, target.revision ?? '', file],
            {
              env: adapterEnv,
              timeout,
              signal: interruption.signal,
              maxBuffer: 32768,
            },
          ).catch(() => {
            throw new Error('The configured deployment adapter failed.');
          });
        },
      });
    } finally {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
    }
  });
}
