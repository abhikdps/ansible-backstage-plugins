import { ConfigSources } from '@backstage/config-loader';
import { WinstonLogger } from '@backstage/backend-defaults/rootLogger';
import { hasCompleteAapConfig } from '../setup/config';
import { portalSettingsEnabled, withSettingsDatabase } from './bootstrap';
import { migrateSettings, recoverSettings } from './store';

async function main() {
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
    await recoverSettings(db, action, hasCompleteAapConfig(config));
  });
  logger.info('Portal settings recovery selection saved. Restart the backend.');
}

main().catch(error => {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'Portal settings recovery failed.'}\n`,
  );
  process.exitCode = 1;
});
