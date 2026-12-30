const { createJiti } = require('jiti');

const load = createJiti(__filename);
const { recoverPortalSettings } = load(
  '@ansible/portal-admin-backend/recovery',
);
const { portalSettingsRegistration } = load('../src/settingsComposition');

recoverPortalSettings(portalSettingsRegistration).catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
