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

## Project a saved revision locally

From the bundled source workspace, run `yarn workspace backend settings:project`.
This composition command loads the same owner catalog as the wizard and backend.
Set `PORTAL_SETTINGS_OUTPUT` to a new absolute path and pass the same operator
config inputs with `--config`. The command writes the selected application
settings and revision identity to an owner-only file. Treat it as a
deployment secret.

## Use the settings CLI

The `portal-settings` binary calls Portal Admin on the backend URL. From the
source checkout, invoke it with `node workspaces/portal-core/plugins/portal-admin-backend/bin/portal-settings.cjs`.
Use `--url` or `PORTAL_SETTINGS_URL` to select the backend. Supply an authenticated
Backstage bearer credential through `--token-file` (a private file) or
`PORTAL_SETTINGS_TOKEN`. The service checks the same settings read and update
permissions used by Portal Admin for signed-in users.

Use `plan -f settings.yaml` to validate the entire batch. Copy the returned
`expectedRevision` into `apply -f settings.yaml --expect-revision <revision>`.
For a complete deployment-file baseline with no selected revision, use
`--expect-revision none`. Add `--restart` only when the plan calls for an
automatic restart. Check `status` for the selected and running revisions.

```yaml
version: 1
sections:
  ansible.feedback:
    enabled: true
  automation-content.oci-manual-refresh:
    enabled: false
```

`export` writes reusable YAML for selected Portal-managed values. Use `--section`
to limit `export` or `inspect` to one or more owner section IDs. Export omits credentials
and deployment-owned values. For an intentional credential change, supply a private
`--secrets-file` with a top-level mapping from section ID to write-only fields.
Omitted and blank credentials retain the deployment's current credential. Use
`clear --section ansible.feedback --field enabled --expect-revision <revision>`
to remove that saved override and return to the default on restart.

For CI, provision a Backstage external credential restricted to `portal-admin`
and the settings permission names it needs. Grant the exact external subject and
allowed owner sections in `ansible.portal.settings.cli.serviceAccounts`. For
example, a credential provisioned as `external:portal-settings-ci` can manage
the feedback section with this deployment configuration.

```yaml
backend:
  auth:
    externalAccess:
      - type: static
        options:
          subject: external:portal-settings-ci
          token: ${PORTAL_SETTINGS_CI_TOKEN}
        accessRestrictions:
          - plugin: portal-admin
            permission: [portal.settings.read, portal.settings.update]
ansible:
  portal:
    settings:
      cli:
        serviceAccounts:
          - subject: external:portal-settings-ci
            sections: [ansible.feedback]
            edit: true
```

On a fresh profile, run `setup -f setup.yaml --enrollment-file <profile>/enrollment.json --confirm-setup`.
Use a private setup manifest with `version: 1` and `sections` keyed by the wizard's
SDK IDs. Include the AAP connection and the organization scope in
`ansible.aap-connection` and `ansible.aap-organization-scope` respectively. The
organization scope uses `selected`, a list of AAP organization IDs as strings.
The CLI claims enrollment, runs connection discovery, validates the draft, and
applies through the setup-only API. Finish the administrator handoff in the Portal.

For offline recovery, stop the Portal and use the same configuration inputs and
`BACKEND_SECRET` as the failing deployment. Run
`PORTAL_SETTINGS_RECOVERY=last-good yarn workspace backend settings:recover --config <config>`
to restore the last startup-verified revision after a failed boot. Use
`verified-sign-in` after a failed OAuth handoff or `file` to restore a complete
operator-file baseline. `reopen-setup` is for a failed initial candidate with no
verified revision or complete file baseline. It requires explicit fresh-install
intent and a new enrollment credential. Restart the Portal after recovery.

## Activate on stock RHDH in Phase 9

The deployment projection entry point needs the same trusted contributor catalog
as the installed setup plugin. Phase 9 qualifies how to package and supply that
catalog to the unmodified host.

Mount the generated config as an app config input before explicit operator
overrides. Enable the configured AAP backend and OAuth plugins and restart
through deployment tooling. Portal Admin checks the projected revision
and reports the running revision from `/api/portal-admin/setup/status`.
An AAP administrator can then complete handoff using the existing AAP
sign-in extension. Give that identity the Portal Settings read and update
permissions through the deployment's RBAC policy.

A deployment with complete operator-provided AAP and OAuth configuration
skips initial setup and retains its configured sign-in.
