const { createJiti } = require('jiti');

const load = createJiti(__filename);
const { projectPortalSettings } = load(
  '@ansible/portal-admin-backend/projection',
);
const { portalSettingsRegistration } = load('../src/settingsComposition');

projectPortalSettings(portalSettingsRegistration).catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
