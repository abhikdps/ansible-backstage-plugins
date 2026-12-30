import { ConfigSources } from '@backstage/config-loader';
import { WinstonLogger } from '@backstage/backend-defaults/rootLogger';
import type { PortalSettingsRegistration } from '@ansible/portal-plugin-node';
import { portalSettingsEnabled, withSettingsDatabase } from './bootstrap';
import { migrateSettings, recoverSettings } from './store';

export async function recoverPortalSettings(
  registration: PortalSettingsRegistration,
) {
  const action = process.env.PORTAL_SETTINGS_RECOVERY;
  if (
    action !== 'last-good' &&
    action !== 'file' &&
    action !== 'reopen-setup'
  ) {
    throw new Error(
      'Set PORTAL_SETTINGS_RECOVERY to last-good, file or reopen-setup.',
    );
  }
  const config = await ConfigSources.toConfig(
    ConfigSources.default({ watch: false }),
  );
  config.close();
  if (!portalSettingsEnabled(config)) {
    throw new Error(
      'Enable local portal settings in the operator configuration.',
    );
  }
  if (
    action === 'reopen-setup' &&
    !config.getOptionalBoolean('ansible.portal.onboarding.freshInstall')
  ) {
    throw new Error(
      'Explicit fresh-install intent and a new enrollment token are required.',
    );
  }
  const logger = WinstonLogger.create({
    meta: { service: 'portal-settings-recovery' },
  });
  await withSettingsDatabase(config, logger, async db => {
    await migrateSettings(db);
    await recoverSettings(
      db,
      action,
      registration.profile?.configurationState(config) === 'complete',
    );
  });
  logger.info('Portal settings recovery selection saved. Restart the backend.');
}
