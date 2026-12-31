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

## Activate on stock RHDH

Install Portal Admin and the Portal sign-in and settings frontend artifacts as
dynamic plugins. For fresh setup, put `sign-in-page:app/rhaap: true` before
`sign-in-page:app: false` in `app.extensions` and enable the AAP auth lifecycle.
Build a catalog from the same source revision as the enabled
owner artifacts. Include the configured profile's owners when staging a fresh
deployment. For example:

```sh
yarn workspace backend settings:catalog \
  --output /absolute/path/portal-settings-catalog.cjs \
  --owner aap --owner content-management --owner automation-content
```

Mount the catalog read-only under the application directory so Node can resolve
the host's Backstage dependencies. Set
`PORTAL_SETTINGS_CATALOG` to its absolute path for both RHDH and the rollout
worker. Keep the catalog in the worker's Node module lookup path as well. Use the
same operator configuration inputs, PostgreSQL database scope,
and stable `BACKEND_SECRET` for both. For fresh setup, provide an owner-readable
private enrollment file and defer the AAP-dependent backend plugins until the
configured profile starts. For an upgrade, supply the current file-based AAP
connection and OAuth settings and leave the deployment's authentication in place.

Set `ansible.portal.settings.enabled` and
`ansible.portal.settings.rollout.enabled` to `true` to opt into deployment-owned
activation. Run `portal-settings-rollout reconcile` from the deployment's single
scheduled worker with the same operator `--config` inputs as RHDH. Set:

- `PORTAL_ROLLOUT_DIRECTORY` to an absolute, private directory owned by the worker.
- `PORTAL_ROLLOUT_ADAPTER` to an absolute path to the deployment-owned executable.
- `PORTAL_ROLLOUT_READINESS_URL` to the HTTPS origin of the target Portal when it
  differs from `backend.baseUrl`.

The worker calls the adapter with three arguments, `mode`, `revision`, and
`projected-file-path`. In `revision` mode, mount that private file as a separate
startup config input before operator overrides and start the configured plugin
profile. In `file` mode, start the existing configured profile with its operator
files. In `setup` mode, start the enrollment profile. The revision and path
arguments are empty in `file` and `setup` modes. Use a new enrollment credential
after recovering a failed initial setup.

On OpenShift, the adapter supplies the revision file through a versioned Secret
and applies the deployment's normal Operator, Helm, or GitOps rollout. On RHEL,
the adapter stages the file and restarts the managed service. The adapter must
be idempotent, cover only the target deployment, and switch one serving OAuth
generation at a time. Keep the previous deployment inputs available. An
interrupted worker can resume the recorded request. The worker verifies both host
readiness and the exact Portal revision. `portal-settings-rollout status`
reports the deployment state even if RHDH is down. `portal-settings-rollout
rollback` restores the recorded prior runtime, including after a candidate
started successfully but an administrator could not complete OAuth handoff.

An AAP administrator completes handoff through the existing sign-in extension.
Give that identity the Portal Settings read and update permissions through the
deployment's RBAC policy. While that handoff is pending, further saves wait so
the previous deployment remains available for recovery.
