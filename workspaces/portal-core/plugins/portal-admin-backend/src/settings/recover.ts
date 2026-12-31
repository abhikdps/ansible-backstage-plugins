import { ConfigSources } from '@backstage/config-loader';
import { userInfo } from 'node:os';
import { WinstonLogger } from '@backstage/backend-defaults/rootLogger';
import type { PortalSettingsRegistration } from '@ansible/portal-plugin-node';
import { portalSettingsEnabled, withSettingsDatabase } from './bootstrap';
import { readLocalSetup } from '../setup/config';
import { createSetupSessions } from '../setup/sessions';
import { rolloutEnabled } from './rolloutStore';
import {
  migrateSettings,
  recoverSettings,
  restoreVerifiedSignIn,
  SettingsConflict,
} from './store';

export async function recoverPortalSettings(
  registration: PortalSettingsRegistration,
) {
  const action = process.env.PORTAL_SETTINGS_RECOVERY;
  if (
    action !== 'last-good' &&
    action !== 'verified-sign-in' &&
    action !== 'file' &&
    action !== 'reopen-setup'
  ) {
    throw new Error(
      'Set PORTAL_SETTINGS_RECOVERY to last-good, verified-sign-in, file or reopen-setup.',
    );
  }
  const config = await ConfigSources.toConfig(
    ConfigSources.default({ watch: false }),
  );
  config.close();
  if (rolloutEnabled(config)) {
    throw new Error(
      'Use portal-settings-rollout rollback for a deployment-managed Portal.',
    );
  }
  if (!portalSettingsEnabled(config)) {
    throw new Error(
      'Enable local portal settings in the operator configuration.',
    );
  }
  const setup =
    action === 'reopen-setup'
      ? await readLocalSetup(config, registration.profile)
      : undefined;
  if (action === 'reopen-setup' && !setup)
    throw new Error(
      'Explicit fresh-install intent and a new enrollment token are required.',
    );
  const logger = WinstonLogger.create({
    meta: { service: 'portal-settings-recovery' },
  });
  const actor = `os:${userInfo().uid}:${userInfo().username}`;
  const result = await withSettingsDatabase(config, logger, async db => {
    await migrateSettings(db);
    if (action === 'verified-sign-in') {
      return {
        mode: 'revision',
        revision: await restoreVerifiedSignIn(db, actor),
      };
    }
    return recoverSettings(
      db,
      action,
      registration.profile?.configurationState(config) === 'complete',
      {
        actor,
        verifyEnrollment:
          setup &&
          (async transaction => {
            const sessions = await createSetupSessions(
              transaction,
              setup.enrollment,
            );
            if (!(await sessions.isUnused()))
              throw new SettingsConflict(
                'Generate a new, unexpired enrollment token before reopening setup.',
              );
          }),
      },
    );
  });
  logger.info(
    'Portal settings recovery selection saved. Restart the backend.',
    result,
  );
}
