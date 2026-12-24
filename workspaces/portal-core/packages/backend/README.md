# example-backend

This package is an EXAMPLE of a Backstage backend.

The main purpose of this package is to provide a test bed for Backstage plugins
that have a backend part. Feel free to experiment locally or within your fork by
adding dependencies and routes to this backend, to try things out.

Our goal is to eventually amend the create-app flow of the CLI, such that a
production ready version of a backend skeleton is made alongside the frontend
app. Until then, feel free to experiment here!

## Development

To run the example backend, first go to the project root and run

```bash
yarn install
```

You should only need to do this once.

After that, go to the `packages/backend` directory and run

```bash
yarn start
```

If you want to override any configuration locally, for example adding any secrets,
you can do so in `app-config.local.yaml`.

The backend starts up on port 7007 per default.

## Populating The Catalog

If you want to use the catalog functionality, you need to add so called
locations to the backend. These are places where the backend can find some
entity descriptor data to consume and serve. For more information, see
[Software Catalog Overview - Adding Components to the Catalog](https://backstage.io/docs/features/software-catalog/#adding-components-to-the-catalog).

To get started quickly, this template already includes some statically configured example locations
in `app-config.yaml` under `catalog.locations`. You can remove and replace these locations as you
like, and also override them for local development in `app-config.local.yaml`.

## Authentication

We chose [Passport](http://www.passportjs.org/) as authentication platform due
to its comprehensive set of supported authentication
[strategies](http://www.passportjs.org/packages/).

Read more about the
[auth-backend](https://github.com/backstage/backstage/blob/master/plugins/auth-backend/README.md)
and
[how to add a new provider](https://github.com/backstage/backstage/blob/master/docs/auth/add-auth-provider.md)

## Documentation

- [Backstage Readme](https://github.com/backstage/backstage/blob/master/README.md)
- [Backstage Documentation](https://backstage.io/docs)

## Local first-run setup

Use this profile for a fresh, disposable local instance. Run these commands from
the repository root. Keep the temporary profile and its private credential file
outside the repository.

```bash
setup_dir=$(mktemp -d /tmp/portal-setup.XXXXXX)
node - "$setup_dir" <<'NODE'
const { randomBytes } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const directory = process.argv[2];
const token = randomBytes(32).toString('base64url');
writeFileSync(
  `${directory}/enrollment.json`,
  JSON.stringify({ token, expiresAt: new Date(Date.now() + 30 * 60_000) }),
  { mode: 0o600, flag: 'wx' },
);
NODE
cat > "$setup_dir/setup.yaml" <<EOF_CONFIG
backend:
  baseUrl: http://127.0.0.1:7007
  listen:
    host: 127.0.0.1
    port: 7007
  database:
    plugin:
      portal-admin:
        connection:
          directory: $setup_dir/db
          filename: portal-admin.sqlite
ansible:
  portal:
    onboarding:
      enabled: true
      freshInstall: true
      credentialFile: $setup_dir/enrollment.json
EOF_CONFIG
yarn workspace backend start --entrypoint src/index \
  --config "$PWD/app-config.yaml" --config "$setup_dir/setup.yaml"
```

Open `http://127.0.0.1:7007/api/portal-admin/setup` and enter the token from
the private `enrollment.json` file. Use a fresh token file and restart the
backend for another claim after ending the session. Keep the same database to
preserve enrollment consumption. Existing resolved AAP configuration selects the
normal portal or closes setup if the configuration is partial.

The local setup form checks AAP connection and credential format using a
setup-only session.

### Save local AAP settings across restarts

For a new local setup, provision the SQLite file in the directory named in the
setup profile and supply a stable settings key in the backend environment.
Keep the directory, database, and key for subsequent restarts.

```bash
install -d -m 700 "$setup_dir/db"
(umask 077; touch "$setup_dir/db/portal-admin.sqlite")
export BACKEND_SECRET="$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))")"
cat >> "$setup_dir/setup.yaml" <<'EOF_SETTINGS'
    settings:
      enabled: true
EOF_SETTINGS
```

Start the backend with the same config files, claim setup, and select
**Save settings for restart**. Apply saves one encrypted revision and ends the
setup session. Restart the backend manually using the same config and key.
The startup log reports the loaded revision and source labels after successful
backend initialization. Explicit operator configuration takes precedence over
saved settings.

For offline recovery, stop the backend. Use `last-good` to select an earlier
verified revision, `file` with a complete operator-file AAP baseline, or
`reopen-setup` after a failed first apply with no verified baseline. Reopening
setup requires the fresh-install configuration and a new enrollment credential.

```bash
PORTAL_SETTINGS_RECOVERY=last-good yarn workspace backend settings:recover \
  --config "$PWD/app-config.yaml" --config "$setup_dir/setup.yaml"
```

Include any additional operator config files in the recovery command. After the
command reports the recovery selection, start the backend with its normal entry
point. Recovery preserves the saved revisions.

### Edit saved settings from the local portal

After the backend loads a saved AAP revision, sign in to the native portal as
an administrator with `portal.settings.read` and `portal.settings.update`.
Open **Administration → Portal configuration**. The AAP section shows which
values are controlled by operator configuration. Credential fields accept
replacement values and preserve the stored credentials when left blank.

Install the Content Management frontend contribution and enable the matching
local backend switch to edit PAH schedules.

```yaml
ansible:
  portal:
    settings:
      enabled: true
      pah:
        enabled: true
```

The PAH editor uses the active catalog configuration root and the provider
named for the active auth environment. A repository array declared in operator
configuration is read-only here. An explicit PAH provider disablement in
operator configuration also takes precedence. Set `pah.enabled` to false and
restart to remove the editor, its operations, and the saved PAH values from
effective configuration. Saved revisions remain available for re-enablement.

Both editors queue changes for a manual backend restart. Reload a section when
the revision changes. The local Phase 3 administration API uses an existing
saved AAP revision as its starting point.
