# Test Portal onboarding locally

## Fresh setup with automatic restart

From the repository root on `feat/portal-admin-onboarding`, install dependencies
and start the Portal. Keep this terminal open.

```bash
yarn install --immutable
yarn start:fresh
```

Open the **Wizard** URL printed by the command and paste the **Enrollment token**
from the same terminal. Enter the AAP gateway URL, service token, OAuth client ID,
and OAuth client secret in the wizard. AAP can be offline until you select
**Check connection**. For a real AAP instance, create the OAuth application and
service token as described below and register the **OAuth callback** printed by
the launcher. If AAP uses a private CA, set `NODE_EXTRA_CA_CERTS` before launch.

To test with synthetic data instead, start the fixture in a second terminal.
With default ports, use `http://127.0.0.1:17077` and the credentials in the
[fixture table](#4-test-fresh-setup-in-the-browser).

```bash
node .sdlc/specs/001-portal-admin-onboarding/fixtures/aap.cjs
```

Open **OAuth callback and TLS** to check the callback and see the two certificate
checks. The generated profile sets both to verified TLS. Use a private CA bundle
for an AAP gateway with a private certificate.

After checking the connection, select organizations and choose **Continue to
plugin settings**. Expand the relevant settings to configure AAP identity sync,
AAP job-template sync, PAH collections if enabled, Git discovery, and OCI registry
discovery. Each AAP sync has its own interval and timeout. PAH and Git support a
default schedule and source overrides. OCI scheduling applies per registry.
Review the draft and select **Save and restart**.
Wait for **Open portal sign-in**, then select **Sign in with AAP**. The same tab
opens AAP and returns to the Portal. Sign in as an AAP administrator and select
**Complete setup** after returning. The launcher prints the revision it restarts
for and the Portal URL when the app is ready.

Press Ctrl+C to stop the launcher and both Portal processes. To reopen the same
profile, use the printed `yarn start:fresh --resume` command with the same CA
configuration. Resuming an older profile preserves its saved AAP settings and
enables same-tab sign-in. If the previous handoff is still pending, open the
Portal URL and complete it there.
Run `yarn start:fresh` again to create an empty profile. If you need different ports,
pass `--app-port` and `--backend-port` and use the matching ports in the OAuth
callback and the fixture's `PORTAL_TEST_APP_PORT` and `PORTAL_TEST_BACKEND_PORT`.

### Delegate plugin settings to the wizard

The bundled base config includes example provider declarations that the wizard
shows as deployment-owned. To try editable settings, copy the base config and
use it for a new local profile. The launcher remembers this path when resuming
the profile.

```bash
cp app-config.yaml app-config.wizard.yaml
# Edit app-config.wizard.yaml as described below.
yarn start:fresh --base-config ./app-config.wizard.yaml
```

- Remove the specific AAP `orgsUsersTeams` or `jobTemplates` settings you want to
  configure under `catalog.providers.rhaap.development.sync`. If a split
  `catalog.providers.aap` root exists, use that root.
- For PAH, set `ansible.portal.settings.pah.enabled: true` and remove the
  `pahCollections.repositories` list from the active content root to let the
  wizard own it. Remove its `enabled` or `schedule` values if you also want to
  delegate those controls. Set `ansible.portal.settings.pah.live: true` in the
  base config to apply repository edits without a Portal restart. When the
  catalog uses in-memory SQLite, the launcher provisions `catalog.sqlite` in
  the private profile at creation or on the next `--resume`. Existing setup
  revisions and any configured persistent catalog storage carry over. The
  catalog repopulates from its sources on sync when it gets a new database.
- For Git, keep the deployment's `integrations.github` and `integrations.gitlab`
  connections. Unset `sync.ansibleGitContents.providers` to let the wizard
  choose sources from those connections. Unset `enabled` and `schedule` to
  delegate the toggle and default schedule. For both Git and PAH, prefer
  `catalog.providers.content` when that root is present.
- For OCI, add approved connections as shown below. Leave `registries` unset
  to delegate the active list to setup. Keep credentials and certificate trust
  with the deployment. A configured `registries` list, including an empty list,
  takes precedence over the wizard.
- For Content Development, leave `ansible.devSpaces.baseUrl` and
  `ansible.ee.usePopupOAuth` unset to delegate those settings. Add approved
  Dev Spaces choices to the alternate base config. Both the wizard and
  **Admin settings → Content Development** use those choices. The Creator
  Service is configured through the deployment and the UI shows its status.
  The first-boot restart applies the selections. After a Day 2 save, stop
  the local supervisor with Ctrl+C and run `yarn start:fresh --resume <profile>`
  with the printed profile directory to apply the pending settings.
- Set `ansible.content-development.enabled: false` to hide the Content
  Development sections and skip their saved projections. Existing revisions
  remain available when the contributor is enabled again.

```yaml
ansible:
  content-development:
    approvedDevSpacesEndpoints:
      - id: team-dev-spaces
        label: Team Dev Spaces
        url: https://devspaces.example.com
catalog:
  providers:
    automationContent:
      approvedRegistries:
        - name: internal-quay
          url: https://quay.example.com
          auth:
            type: bearer
            token: ${PORTAL_OCI_TEST_TOKEN}
```

Keep the alternate config and any credentials out of Git. Supply credentials
through deployment configuration or environment variables.

To test logout with a real gateway, select **Sign out** from the Portal’s
profile menu, then **Confirm Logout** on AAP. The Portal clears its session
before opening the gateway configured in the running profile. To return to the
Portal automatically, add the exact Portal URL printed by the launcher to the
OAuth application’s **Post logout redirect URIs**. For the default local profile
this is `http://127.0.0.1:3000/`. When AAP accepts that URL, **Confirm Logout**
returns you to Portal sign-in. Otherwise, AAP uses its default landing page and
you can reopen the Portal. If AAP uses an external identity provider, its
separate session can still affect whether you see a login prompt.

## Change AAP settings in an existing local profile

Open **Administration → Portal Configuration → Connections → AAP connection**
in a profile running under `yarn start:fresh`. If you are switching gateways,
enter the service token and OAuth client secret for the new gateway. Register
the profile's existing callback URL on that AAP instance, and start the Portal
with `NODE_EXTRA_CA_CERTS` if the instance uses a private CA.

Select **Save**, then **Save and restart** in the confirmation dialog. A change
to the gateway or service token must pass the organization access check. The
launcher restarts the same profile and reports the running revision. When OAuth
settings change, sign in as an AAP administrator and select **Complete setup**
to verify the new connection. Service-token-only changes preserve the OAuth
handoff. If another edit is already pending a manual restart, activate it first
by stopping and resuming the same profile.

If the saved revision fails to start, the launcher attempts once to restore the
previous running revision. A process that stays up without reaching readiness
can take up to three minutes to enter recovery. If the Portal starts but the
new OAuth client fails to sign in, stop the launcher and use this command to
restore the last revision with a verified AAP administrator sign-in.

```bash
yarn start:fresh --resume /absolute/path/to/your/profile --restore-aap-sign-in
```

The failed revision remains available for diagnosis. PAH changes still require
manual activation. To show the PAH section, set
`ansible.portal.settings.pah.enabled` to `true` in the profile's `app-config.json`
before resuming it. Operator-provided repository lists are read-only in the UI.

## Manual restart and preconfigured upgrade

The remaining steps use `yarn start` directly to exercise manual activation and
the preconfigured upgrade path. Use these commands when testing operator
configuration precedence or comparing against the supervised flow.

## 1. Install dependencies

Run from a checkout of `feat/portal-admin-onboarding` with Node.js 22 or 24.
Use a fresh terminal and a checkout without AAP values in `.env`, `.env.yarn`,
or `app-config.local.yaml`. A complete operator configuration opens the normal
portal, and a partial configuration closes enrollment.

```bash
yarn install --immutable
```

The examples use ports `3000`, `7007`, and `17077`. If needed, set
`PORTAL_TEST_APP_PORT`, `PORTAL_TEST_BACKEND_PORT`, or `PORTAL_TEST_AAP_PORT`
before generating the profile. Use the printed URLs consistently. The wizard
checks that browser submissions come from its configured origin.

## 2. Create an isolated profile

### Prepare credentials for a real AAP instance

In AAP, create a dedicated **Confidential** OAuth application with the
**Authorization code** grant. Register the exact callback printed by the
profile generator. With default ports it is
`http://127.0.0.1:7007/api/auth/rhaap/handler/frame`. If your AAP deployment
requires an HTTPS redirect, use a Portal dev deployment with a trusted HTTPS
callback. Create a separate **Read** API token for the service account with
access to the organizations and catalog data you intend to sync. Have the
token, OAuth client ID, and client secret ready to enter in the wizard.
[Red Hat OAuth and token setup](https://docs.redhat.com/en/documentation/red_hat_ansible_automation_platform/2.6/install-proc_self_service_create_oauth_app).

For the manual profile below, explicitly allowlist the real gateway URL before
generating the profile. Enter the same URL in the wizard. The one-command flow
above selects the URL in the wizard.

```bash
export PORTAL_TEST_AAP_URL=https://aap.example.com
# For a gateway that uses a private CA, also set:
# export NODE_EXTRA_CA_CERTS=/absolute/path/to/company-ca.pem
```

### Generate the profile

Leave `PORTAL_TEST_AAP_URL` unset to use the fixture.

Run this in Terminal A from the repository root. It creates an enrollment
credential, a disposable SQLite database, and keys that persist across
restarts. The printed path is also needed in Terminal B when using the fixture.

```bash
export PORTAL_TEST_PROFILE="$(mktemp -d /tmp/portal-wizard.XXXXXX)"

node <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const dir = process.env.PORTAL_TEST_PROFILE;
const appPort = Number(process.env.PORTAL_TEST_APP_PORT || 3000);
const backendPort = Number(process.env.PORTAL_TEST_BACKEND_PORT || 7007);
const aapPort = Number(process.env.PORTAL_TEST_AAP_PORT || 17077);
const appUrl = `http://127.0.0.1:${appPort}`;
const backendUrl = `http://127.0.0.1:${backendPort}`;
const realAapUrl = process.env.PORTAL_TEST_AAP_URL;
const aapUrl = realAapUrl || `http://127.0.0.1:${aapPort}`;
const credentialFile = path.join(dir, 'enrollment.json');
const catalogFile = path.join(dir, 'catalog.yaml');
const dbDir = path.join(dir, 'db');
const write = (file, contents) =>
  fs.writeFileSync(file, contents, { mode: 0o600, flag: 'wx' });

fs.mkdirSync(dbDir, { mode: 0o700 });
write(path.join(dbDir, 'portal-admin.sqlite'), '');
write(credentialFile, JSON.stringify({
  token: randomBytes(32).toString('base64url'),
  expiresAt: new Date(Date.now() + 55 * 60_000).toISOString(),
}, null, 2) + '\n');

const jsonConfig = {
  app_baseUrl: appUrl,
  backend_baseUrl: backendUrl,
  backend_listen_host: '127.0.0.1',
  backend_listen_port: backendPort,
  backend_cors_origin: appUrl,
  backend_database_plugin: {
    'portal-admin': {
      connection: { directory: dbDir, filename: 'portal-admin.sqlite' },
    },
  },
  ansible_portal_onboarding: {
    enabled: true,
    freshInstall: true,
    credentialFile,
    allowedAapUrls: [aapUrl],
  },
  ansible_portal_settings_enabled: true,
  ansible_compliance_enabled: false,
  enableExperimentalRedirectFlow: false,
};
if (!realAapUrl) {
  const identities = ['wizard-admin', 'aap-user-1'];
  write(catalogFile, identities.map(name => [
    'apiVersion: backstage.io/v1alpha1',
    'kind: User',
    'metadata:',
    `  name: ${name}`,
    '  annotations:',
    "    aap.platform/is_superuser: 'true'",
    'spec:',
    '  profile:',
    '    displayName: Wizard Admin',
    '    email: wizard-admin@example.test',
    '  memberOf: []',
  ].join('\n')).join('\n---\n') + '\n');
  Object.assign(jsonConfig, {
    auth_providers_rhaap_development_signIn_resolvers: [
      { resolver: 'usernameMatchingUser' },
    ],
    catalog_locations: [{ type: 'file', target: catalogFile }],
    catalog_rules: [{ allow: [
      'Component', 'System', 'Domain', 'Group', 'User',
      'Resource', 'Location', 'Template', 'API',
    ] }],
    permission_rbac_admin_users: identities.map(name => ({ name: `user:default/${name}` })),
    permission_rbac_admin_superUsers: identities.map(name => ({ name: `user:default/${name}` })),
  });
}
const env = {
  PORTAL_TEST_AAP_MODE: realAapUrl ? 'real' : 'fixture',
  PORTAL_TEST_APP_PORT: appPort,
  PORTAL_TEST_BACKEND_PORT: backendPort,
  PORTAL_TEST_AAP_PORT: aapPort,
  BACKEND_SECRET: randomBytes(32).toString('base64'),
  AUTH_SIGNING_KEY: randomBytes(32).toString('base64'),
  ...Object.fromEntries(Object.entries(jsonConfig).map(([key, value]) =>
    [`APP_CONFIG_${key}`, JSON.stringify(value)])),
};
const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
write(path.join(dir, 'profile.env'), Object.entries(env).map(([key, value]) =>
  `export ${key}=${quote(value)}`).join('\n') + '\n');

console.log(`Profile directory  ${dir}`);
console.log(`Wizard             ${backendUrl}/api/portal-admin/setup`);
console.log(`Portal             ${appUrl}/`);
console.log(`AAP URL            ${aapUrl}`);
console.log(`OAuth callback     ${backendUrl}/api/auth/rhaap/handler/frame`);
NODE
```

## 3. Start the Portal

For a real AAP instance, go straight to the Terminal A command below. For the
fixture, go to the repository root in **Terminal B**, set the profile path to
the value printed in Terminal A, and keep the fixture running.

```bash
export PORTAL_TEST_PROFILE=/tmp/portal-wizard.REPLACE_ME
. "$PORTAL_TEST_PROFILE/profile.env"
node .sdlc/specs/001-portal-admin-onboarding/fixtures/aap.cjs
```

In **Terminal A**, start the Portal from the repository root. This command
clears inherited Portal config environment variables for the child process
and then loads the generated profile.

```bash
bash -c '
  for key in ${!APP_CONFIG_@}; do unset "$key"; done
  unset AAP_HOST AAP_API_TOKEN AAP_AUTH_CLIENT_ID AAP_AUTH_CLIENT_SECRET
  . "$1/profile.env"
  if [[ "$2" == upgrade ]]; then
    if [[ "$PORTAL_TEST_AAP_MODE" != fixture ]]; then
      echo "The scripted upgrade check requires a fixture profile." >&2
      exit 1
    fi
    export AAP_HOST="http://127.0.0.1:$PORTAL_TEST_AAP_PORT"
    export AAP_API_TOKEN=wizard-token
    export AAP_AUTH_CLIENT_ID=wizard-client
    export AAP_AUTH_CLIENT_SECRET=wizard-secret
  fi
  exec yarn start
' _ "$PORTAL_TEST_PROFILE" fresh
```

Open the wizard URL printed in step 2. With default ports it is
[http://127.0.0.1:7007/api/portal-admin/setup](http://127.0.0.1:7007/api/portal-admin/setup).
The app on port `3000` is the bundled Portal sign-in.

## 4. Test fresh setup in the browser

1. Read the `token` in `$PORTAL_TEST_PROFILE/enrollment.json` and paste it
   into **Enrollment token**. Select **Claim setup**. The credential expires
   55 minutes after generation.
2. Fill in the connection form and select **Check connection**. If you are
   using a real instance, enter the allowlisted gateway URL and the token and
   OAuth credentials you obtained in step 2.

   | Field               | Fixture value                         |
   | ------------------- | ------------------------------------- |
   | AAP URL             | The AAP fixture URL printed in step 2 |
   | Service token       | `wizard-token`                        |
   | OAuth client ID     | `wizard-client`                       |
   | OAuth client secret | `wizard-secret`                       |

3. Confirm the displayed callback. With default ports it is
   `http://127.0.0.1:7007/api/auth/rhaap/handler/frame`.
4. Choose the organizations to sync. The fixture offers **Engineering** and
   **Platform**. Select **Review**, then **Save settings for restart**.
5. Stop **Terminal A** with Ctrl+C. Run the same **Portal** command from step 3
   with the same profile and `fresh` argument. If using the fixture, leave
   Terminal B running.
6. Return to the pending wizard page. It detects the running revision and shows
   **Open portal sign-in**. If you closed the page, open the Portal URL printed
   in step 2. Choose **RH AAP** and sign in with an AAP superuser to check
   **Administration → Portal configuration** under the bundled app's default
   RBAC configuration. With the fixture, use its synthetic **Wizard Admin**
   account.

Check the revision before and after restart using the backend URL. With
default ports:

```bash
curl -fsS http://127.0.0.1:7007/api/portal-admin/setup/status
```

Expect `{"state":"pending-restart"}` after Apply and
`{"state":"running","revision":"…"}` after restart. Prepare a new profile
for a separate fresh run. Each profile gets a fresh enrollment credential,
database, and keys.

## 5. Test the preconfigured upgrade with the fixture

1. Stop Terminal A and run `unset PORTAL_TEST_AAP_URL`. In that terminal,
   repeat the profile generator from step 2 to create a second profile
   with a fresh SQLite database. Keep the same ports and leave the fixture
   running.
2. Run the **Portal** command from step 3 with the final argument changed
   from `fresh` to `upgrade`. This supplies the complete AAP connection
   through operator environment variables.
3. Open the Portal and choose **RH AAP**. Expect the usual sign-in. With
   default ports, the following requests should return HTTP `404` and
   `302` respectively.

```bash
curl -sS -o /dev/null -w '%{http_code}\n' \
  http://127.0.0.1:7007/api/portal-admin/setup/status
curl -sS -o /dev/null -w '%{http_code}\n' \
  'http://127.0.0.1:7007/api/auth/rhaap/start?env=development'
```

## Stop and troubleshoot

- Press Ctrl+C in Terminal A to stop the Portal and in Terminal B if you
  started the fixture. Keep the profile directory if you want to resume a
  saved configuration.
- If the first page shows a simple validation form, check
  `ansible.portal.onboarding.allowedAapUrls` and
  `ansible.portal.settings.enabled` in the loaded profile.
- If the wizard skips setup or reports partial AAP configuration on a fresh
  run, check for AAP values in the checkout's local config or dotenv files.
- If connection validation fails, check the exact allowlisted URL, the
  service token's access to AAP organizations, and the Node trust store.
  If sign-in fails immediately after restart, retry once the catalog has
  processed the AAP users, or the local users if you are using the fixture.

The bundled app uses its normal sign-in screen. To test the separate
**Complete setup** OAuth handoff, use the
[stock RHDH deployment profile](../../../workspaces/portal-core/plugins/portal-admin-backend/README.md)
with the AAP Auth frontend and backend plugins. The
[Phase 5 verification](plan.md#phase-5-verification) records the stock-image
results.
