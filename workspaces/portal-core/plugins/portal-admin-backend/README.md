# Portal Admin backend

This plugin serves the first-run wizard at `/api/portal-admin/setup` and
owns the Portal settings revision store. The bundled backend includes the
plugin and reads saved revisions before initializing AAP consumers.

## Fresh profile

On a fresh deployment, install this dynamic backend plugin and the
`@ansible/aap-app-auth` frontend module. Select `sign-in-page:app/rhaap` through
the host's extension configuration. Its native app-root wrapper also shows the
setup link while the fresh or pending-restart profile is active. Install the AAP-dependent backend
features with the configured profile after Apply. On current stock RHDH use
an empty `auth.providers` map for the fresh profile.

Set `ansible.portal.onboarding.enabled` and `freshInstall` to true. Configure
`credentialFile` as an absolute path to a private file owned by the backend
operator. Its JSON fields are `token` (32 random bytes encoded as unpadded
base64url) and `expiresAt` (an ISO 8601 timestamp within one hour).
`allowedAapUrls` lists the exact AAP base URLs the wizard may contact.
The wizard uses the deployment's trusted TLS configuration and displays the
deployment-provided portal and callback URLs for confirmation.

Enable `ansible.portal.settings.enabled`, provision the
`portal-admin.sqlite` file in the absolute SQLite directory configured under
`backend.database.plugin.portal-admin.connection`, and supply `BACKEND_SECRET`
from deployment secret storage. The local qualification uses SQLite, an
explicit operator restart, and AAP fixture credentials.

## Activate on stock RHDH

After Apply, use the bundled `portal-settings-project` executable from the
backend artifact, or run
`yarn workspace @ansible/portal-admin-backend settings:project` in the
source workspace. Set `PORTAL_SETTINGS_OUTPUT` to a new absolute path and
pass the same operator config inputs with `--config`. The command writes
the selected application settings and revision identity to a new file
with owner-only permissions. Treat that file as a deployment secret.

Mount the generated config as an app config input before explicit operator
overrides. Enable the configured AAP backend and OAuth plugins and restart
through deployment tooling. Portal Admin checks the projected revision
and reports the running revision from `/api/portal-admin/setup/status`.
An AAP administrator can then complete handoff using the existing AAP
sign-in extension. Give that identity the Portal Settings read and update
permissions through the deployment's RBAC policy.

A deployment with complete operator-provided AAP and OAuth configuration
skips initial setup and retains its configured sign-in.
