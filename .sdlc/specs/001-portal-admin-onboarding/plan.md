# Portal onboarding and extensible administration

**Local implementation** on `feat/portal-admin-onboarding` from main `51e3fa64`. The [Phase 0 findings](phase-0-findings.md) record the initial experiments. Phases 1 through 6 have local verification. Phase 7 starts with the BUI admin settings page and shared restart confirmation. Stock RHDH rollout remains in Phase 9.

Bring the first-run setup, connection management, recovery and automation workflows from [PR #222](https://github.com/ansible/ansible-backstage-plugins/pull/222/files) into the native portal. The host owns the setup lifecycle and administration experience through its plugins. Plugin owners contribute their settings through the SDK and retain their domain logic. Downstream RHDH has an immutable base application. Ship the feature through dynamic plugins and supported deployment configuration. A new contributor should require only its own package changes and deployment configuration.

Use proposed host ADRs [001](../../../docs/adrs/host/001-config-storage-and-precedence.md), [002](../../../docs/adrs/host/002-config-boundary-rule.md), [003](../../../docs/adrs/host/003-admin-experience-wizard-and-settings.md), [004](../../../docs/adrs/host/004-auth-and-restart-lifecycle.md) and [005](../../../docs/adrs/host/005-deployment-architecture.md) as the design baseline. Package names, the startup manifest, environment precedence and recovery mechanics below are recommendations to validate.

## Architecture overview

The target architecture brings first-run setup, Day 2 administration, and headless management into the same portal. The startup loader activates settings that consumers read at boot. Owners apply live settings to their running services and report the applied state through the same administration shell.

```mermaid
flowchart TB
    Setup["First-run setup in Backstage UI<br/>One-time operator claim"]
    Admin["Portal Core administration in Backstage UI<br/>Day 2 settings"]
    Headless["CLI and automation"]
    SDK["Portal SDK<br/>Owner settings declarations and editors"]
    Owners["Capability owners<br/>AAP, Content Management, and other plugins"]
    OwnerAPI["Owner APIs and storage<br/>Plugin-managed settings"]
    Live["Running owner services<br/>Apply live settings and report status"]
    Backend["Portal admin backend<br/>Setup state, permissions, validation, and apply"]
    Store[("Portal settings database<br/>Saved revisions and encrypted secrets")]
    Restart["Local supervisor or deployment tooling<br/>Restart and verify the selected revision"]
    Deploy["Deployment config and trusted<br/>installation metadata"]
    Loader["Startup configuration<br/>Bundled loader or deployment projection"]
    Root["Backstage rootConfig"]

    Setup -->|"Setup-only session"| Backend
    Admin -->|"Authorized settings requests"| Backend
    Headless -->|"Authenticated API"| Backend
    Owners -->|"Contribute settings"| SDK
    SDK --> Admin
    Admin -->|"Plugin-managed settings"| OwnerAPI
    OwnerAPI -->|"Saved runtime settings"| Live
    Backend -->|"Save startup settings and restart request"| Store
    Store -->|"Pending activation"| Restart
    Restart -->|"Restart with selected revision"| Loader
    Store -->|"Selected revision"| Loader
    Deploy --> Loader
    Loader --> Root
    Root -->|"Effective runtime config"| Owners
```

The local implementation covers restricted setup, durable settings, restart and rollback, SDK integration and the authentication handoff. The diagram shows the target deployment architecture.

## Delivery sequence and review gates

Each row is a separately reviewable milestone. Start locally. Keep the feature opt-in until the deployment checks pass.

| Phase | Deliverable                                      | Evidence required to proceed                                                                                                                                                                                                                                                                                                     |
| ----- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | Architecture experiments                         | Complete checks 0.1–0.5. Review the results and open decisions before starting Phase 1 or fixing package boundaries.                                                                                                                                                                                                             |
| 1     | Minimal bootstrap                                | Boot a verified fresh local instance with no AAP credentials, claim setup once and validate candidate input. Verify restricted access and normal startup for preconfigured instances.                                                                                                                                            |
| 2     | Durable configuration                            | A real consumer reads a saved revision after process restart. Verify migrations, source precedence, encryption, stale-write rejection and rollback.                                                                                                                                                                              |
| 3     | SDK contributions                                | Integrate AAP and Content Management with the existing settings contract and shell. Cover standard and custom editors, earlier manifests, removal and re-enable. Keep additions experimental through the third-owner check.                                                                                                      |
| 4     | Authentication lifecycle                         | Exercise setup, dual sign-in, normal sign-in and recovery, including concurrent setup, logout, failed OAuth and session invalidation.                                                                                                                                                                                            |
| 5     | First-run wizard                                 | Verify stock RHDH startup with installed plugins first. Complete all four steps on a fresh instance, restart, confirm the active revision and finish the AAP administrator handoff. Verify the preconfigured upgrade path separately.                                                                                            |
| 6     | Administration shell                             | Verify permission-aware navigation, direct routes, lazy loading and existing RBAC with and without Scaffolder.                                                                                                                                                                                                                   |
| 7     | Backstage UI, SDK apply rules and owner settings | Verify both settings surfaces, shared restart confirmation, automatic local AAP and OAuth activation and recovery. Add, reschedule and remove PAH repositories live. Verify real provider behavior after edits, including namespace compatibility, multi-org selection, shared integrations and sync across sessions.            |
| 8     | CLI and configuration as code                    | Exercise authorized API and CLI operations, atomic YAML import, redacted export, repeat runs, reset and offline recovery.                                                                                                                                                                                                        |
| 9     | RHDH deployment qualification and rollout        | Repeat the Phase 0 upgrade matrix on OpenShift and RHEL. Verify first boot, configuration loading and sign-in through installed plugins and deployment configuration on stock RHDH. Qualify automatic projection, restart, failed rollout and recovery in each environment. Publish verified operator guidance and SDK examples. |

### Phase 0 experiments

Keep each experiment small. Capture the input configuration, observed behavior, failures and proposed decision for each check. Separate local results from RHDH evidence and record any unverified deployment assumptions.

#### 0.1 — Boot without AAP and verify setup permissions

Trace the bundled backend’s dependency graph. The [catalog reader](../../../workspaces/aap/plugins/catalog-backend-module-aap/src/catalog/providers/config.ts) requires a URL and token for configured providers. The [user provisioner](../../../workspaces/aap/plugins/catalog-backend-module-rhaap-user-provisioner/src/UserProvisionerProvider.ts) requires a URL at construction. Exercise auth, service factories, catalog, Scaffolder and scheduled tasks with no AAP credentials. Setup must be reachable without placeholder values or calls to unconfigured services.

The [default RBAC policy in app-config](../../../app-config.yaml) grants `user:default/admin` superuser privileges. Prove the setup session can only inspect setup status, validate and apply initial settings. Check effective permissions through direct backend requests as well as the UI. Ordinary admin settings, RBAC changes, catalog sync and Scaffolder actions must be denied. Verify the session loses access when setup ends.

#### 0.2 — Persist one real setting across a process restart

The default local database uses in-memory SQLite. Use an opt-in persistent SQLite directory or PostgreSQL. Read a setting before `rootConfig` is constructed, independently of runtime plugin registration. Verify the early reader and plugin migrations resolve the same physical database and schema. Record how the later recovery CLI will resolve that identity. Save a change, restart the process and check the actual consumer’s value and source. Repeat with an explicit file override and after removing it.

Identify where the supported RHDH host can install the early reader and supply trusted ownership metadata. Verify the loading order before committing to the package split. A local backend test alone establishes only local feasibility.

#### 0.3 — Connect the existing settings SDK to native contributions

Use an existing-format `PluginManifest.settings` declaration from a test contributor. Pass its `SettingsContribution` through the proposed native blueprint and provider to `SettingsShell`. Bind the declared operation IDs to authorized load and save handlers. Exercise load, validation, save, reset, permission denial and read-only fields. Check that a manifest without settings still loads and a missing handler affects only its section.

Use one AAP setting and one Content Management PAH or SCM setting to trace a write to a real consumer. Verify how a host-wide setting works without a catalog entity and how an entity-scoped operation preserves its existing authorization. Record the transport decision and the smallest compatible SDK changes needed for Phase 3.

#### 0.4 — Remove and re-enable a contributor

Build and start the host without the second package, then repeat with it installed but disabled. Verify no active UI, direct route, writes, scheduled work or injected values for that capability. Re-enable it and validate stored values against the current schema before reuse. Confirm the first contributor still works throughout.

#### 0.5 — Upgrade an existing installation

Capture a working file-configured baseline before enabling administration. Compare sign-in, effective administrator access, active organizations, catalog providers, schedules and source ownership after migration and a second restart. Exercise both legacy and split catalog roots. Require repeatable startup without rewriting operator files, copying file-managed secrets into the database or creating duplicate providers.

| Starting condition                                                                           | Expected behavior                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Administration disabled on a legacy deployment                                               | Preserve the original startup, authentication and catalog behavior.                                                                                                                                   |
| Onboarding enabled on a verified fresh installation with no AAP configuration or saved state | Enter restricted setup after verifying the bootstrap identity.                                                                                                                                        |
| Valid file or environment configuration with absent or empty settings tables                 | Preserve the configured sign-in path and verify administrator access. Keep explicit overrides read-only. Skip first-run setup and leave local access disabled unless explicitly enabled for recovery. |
| Prior setup and a valid saved revision                                                       | Start with the effective configuration, including operator overrides, even when the wizard is disabled.                                                                                               |
| Partial configuration, conflicting roots or ambiguous prior setup                            | Report the conflict for operator resolution. Preserve existing data and keep automatic bootstrap access closed.                                                                                       |
| Required database unavailable, migration failed or secrets unreadable                        | Enter controlled recovery. Preserve state and require operator intervention before reopening access.                                                                                                  |
| Newly applied revision fails verification                                                    | Restore the last verified revision or file baseline. If neither is available, require verified recovery before retrying setup.                                                                        |

Record how the host distinguishes a fresh install from an upgrade, including the case where an existing AAP instance is temporarily unreachable. Empty tables or a failed connection alone must never authorize first-run setup.

## Phase 1 local design

The bundled backend chooses its feature set before plugin initialization. Onboarding disabled or an existing complete AAP configuration selects normal composition. Fresh setup requires explicit operator opt-in, a locally provisioned enrollment credential, loopback binding and persistent SQLite. Partial AAP configuration closes setup and reports the conflict. The operator provisions the fresh profile only for a new local instance. Read and verify saved setup revisions before enabling this path in a deployment that supports persisted portal settings.

The setup profile registers only the setup feature and Backstage platform services, including health. AAP providers, OAuth, catalog, Scaffolder and Compliance enter through normal composition. A successful enrollment claim consumes an expiring credential transactionally and issues an opaque, short-lived, same-origin setup cookie. The setup service verifies the cookie and request origin on writes. It stores consumed enrollment digests and session state in the setup database.

**Deviation from proposed ADR-004.** Fresh setup uses an explicit operator credential exchange on the setup page in place of `ProxiedSignInPage` auto-login. The setup session has no Backstage user principal, catalog membership or RBAC role. The existing administrator and OAuth flows belong to normal composition. The setup shell and endpoints check their own authorization. This design avoids inheriting the bundled administrator identity's superuser grants.

Phase 1 validates the shape of the submitted AAP URL and OAuth and service credentials. Live AAP checks, durable application of settings, restart coordination and subsequent OAuth verification remain in the later phases. Setup validation does not retain the supplied candidate values. The setup implementation starts in the bundled backend to keep the RHDH distribution boundary open.

See the [local backend guide](../../../workspaces/portal-core/packages/backend/README.md) for the opt-in profile.

### Phase 1 local verification

- The bundled backend reached readiness with no AAP credentials. A loopback smoke test claimed setup once, validated synthetic input, verified the Scaffolder route was absent, ended the session and verified that the ended session could no longer validate.
- With onboarding opted in, the legacy and split file-configured fixtures both reached readiness, returned HTTP 302 from the AAP OAuth start route and returned HTTP 404 from the setup path. These fixtures exercise startup and OAuth initiation.
- All 104 backend workspace tests passed, including five setup tests. The setup integration cases cover concurrent claims, expired enrollment, origin enforcement, protected portal routes, session revocation and replay after restart. TypeScript passed. Backend lint reported two existing catalog test warnings and zero errors.

## Phase 2 local design

Add a protected Apply operation for the first AAP connection and OAuth configuration. In one SQLite transaction, verify and close the setup session, check the expected revision, and save the encrypted revision as pending restart. Keep the existing enrollment records through migration. Return the saved revision and the manual restart instruction.

Before plugin initialization, the local root config factory opens the same operator-configured database, reads the selected revision, and merges its approved AAP fields into Backstage configuration. Environment overrides and resolved values from operator files take precedence. Bundled defaults fill missing values. Unresolved environment substitutions leave the corresponding database value available. Keep ownership metadata separate from secret values. Select the normal feature set using the resulting effective configuration.

Track selected and last verified revisions separately. Verify a candidate only after the full backend starts from that revision. A local operator can restore the last verified revision, select a complete file baseline, or reopen setup explicitly after a failed first apply. A failing candidate never opens enrollment automatically. Local verification covers AAP configuration consumption after restart. OAuth sign-in and deployment-specific restart automation are later milestones.

The settings model, source precedence, and existing Backstage consumers apply downstream to RHDH. The local composition and SQLite path are a development integration. Qualify an early root configuration feature, trusted deployment metadata, and the production database and restart integration on the supported RHDH release before exposing onboarding there.

### Phase 2 local verification

| Check                    | Result                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Apply and restart        | One revision was saved and the setup session was revoked. The real bundled backend restarted from SQLite, reached readiness, logged the verified revision, and used the saved values in AAP Catalog requests and the OAuth authorization redirect against a loopback fixture.                                                                      |
| Configuration precedence | Operator-file values overrode the saved service token. An explicit Backstage environment override won over the file for the OAuth client ID. Removing both overrides restored the saved values on the next boot.                                                                                                                                   |
| Rollback                 | An incorrect key blocked startup and kept enrollment closed. The offline recovery command exited successfully after selecting the operator-file baseline. The backend restarted from that baseline and preserved the saved revision. The automated test also restored a previous verified revision after a later test candidate failed to decrypt. |

The SQLite file is explicitly provisioned for a fresh profile. Missing storage fails closed on subsequent boots. The settings-enabled local profile registers guest authentication when the operator explicitly configures it. All 105 backend tests passed, along with type checking and formatting. Backend lint reported zero errors and two existing warnings. The loopback fixture verified configuration consumption and OAuth initiation. Live administrator sign-in and the RHDH integration remain deployment checks.

## Phase 3 local SDK design

A native settings blueprint attaches the existing settings manifest to Portal Core's contribution provider. Portal Core supplies a settings page. The AAP owner supplies a schema-generated connection form, and Content Management supplies an editor for one PAH repository schedule at a time. The SDK stays experimental through the third-owner check.

The host-wide settings API resolves installed section and operation IDs and checks separate Backstage read and edit permissions. It returns effective values, source locks, and secret presence without sending credentials. Saves require the selected revision. They merge permitted fields, preserve omitted secrets and unrelated PAH repositories, and queue a revision for manual restart.

The local startup loader reads the original AAP-only revision format and versioned AAP and PAH revisions. The local deployment controls PAH settings enablement. Disabling it removes the native section, rejects its operations, and skips saved PAH values at startup. Operator-owned PAH configuration follows the existing catalog provider rules.

### Phase 3 local verification

| Check                   | Result                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AAP restart             | The authorized save test started from a Phase 2 AAP-only revision, changed the base URL, preserved the service credential, rejected a stale revision, and restarted with the new URL in the existing AAP config reader. A separate bundled-backend smoke test used a seeded revision and observed its OAuth client ID and AAP service credential against a loopback fixture. |
| PAH restart             | Two authorized saves preserved both repository schedules. The existing PAH reader resolved both after restart through the split content root. The bundled backend requested the saved repository from the loopback fixture. Operator-file ownership of the repository array blocked writes.                                                                                  |
| Contributor disablement | The native test kept AAP visible with PAH enabled, disabled, or absent. The disabled backend returned 404 for PAH reads and writes and omitted its saved repositories from effective config. A loopback process restart made AAP requests without PAH repository requests, and re-enabling restored PAH requests.                                                            |

The backend suite passed 106 tests. Portal Core and the extension host passed 104 tests across the tested suites. Type checking and lint on changed TypeScript passed. This slice uses an existing saved AAP revision, a locally configured PAH contributor and a manual restart. Downstream RHDH packaging and the third-owner SDK check remain open.

## Phase 4 plugin design

The existing `auth-backend-module-rhaap-provider` owns the opt-in lifecycle and the existing `aap-app-auth` sign-in extension owns the browser flow. Register the existing AAP sign-in extension through deployment configuration. The local Phase 1–3 startup harness stays in the bundled app. The downstream distribution must package its early settings loader and fresh-start provider gating through supported RHDH deployment hooks. Qualify that integration before the downstream release.

Setup keeps its one-time, setup-only credential. Apply revokes that session and leaves configuration pending restart. Once the selected configuration is running, the sign-in extension offers AAP OAuth and a restricted local recovery entry. A successful interactive AAP callback for an AAP superuser creates short-lived proof tied to the exact Backstage token and effective OAuth configuration. The handoff action also requires Portal Settings read and update permission. A completed handoff survives restart and revokes local recovery access issued before it. Changes to effective OAuth configuration require another handoff. PAH changes leave the OAuth configuration effective at startup intact.

**Deviations from proposed ADR-004.** Retain the Phase 1 setup-session deviation. The dual-access stage pairs AAP sign-in with a separately issued, expiring recovery credential whose session has no Backstage identity or RBAC grants. Recovery shows limited status and directs the operator to the existing offline configuration recovery tooling. It stays explicit after handoff or during an outage. Use an explicit OAuth action on the enrolled sign-in surface after logout and keep manual local restarts. Deployments that have not opted in retain their current auth composition.

The auth module verifies the running OAuth configuration independently of the settings boot verification. The enrolled frontend uses the OAuth popup so the short-lived proof and callback identity stay in the same browser session. Logout removes the proof from the server and lets Backstage clear the refresh cookie, including when upstream token revocation fails. The offline file recovery path requires a complete operator-provided AAP baseline. The Phase 2 last-good pointer tracks successful startup. RHDH loading, rollout fencing and production database recovery remain deployment qualification checks.

### Phase 4 local verification

| Check         | Result                                                                                                                                                                                                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OAuth handoff | Backstage's OAuth routes completed an interactive login against a loopback AAP token and profile fixture. The handoff rejected a denied login, a non-superuser, denied settings permissions, mismatched token and proof, and proof from the previous OAuth configuration. A successful handoff survived backend restart. |
| Logout        | The provider cleared the refresh and handoff cookies even when AAP token revocation returned an error. The server rejected a retained handoff receipt after logout. The frontend showed an explicit AAP sign-in action on return.                                                                                        |
| Recovery      | Incorrect, expired and cross-origin credential claims were rejected. Concurrent claims produced one session. Recovery access could not authorize handoff and was revoked by OAuth handoff or explicit close. The bundled backend regression suite exercised last-good and operator-file rollback.                        |

Passed 84 auth backend tests, 49 auth frontend tests, 153 AAP client tests and 106 bundled backend regression tests. Type checking and lint on changed source files passed. The RHDH CLI exported both auth plugins locally. Loading them in a running RHDH instance and qualifying the earlier setup and settings loader on an unmodified host remain open.

## Phase 5 wizard design

The startup experiment used the stock ARM64 community `quay.io/rhdh-community/rhdh:2.1.1` image at digest `sha256:d0b5495e476a231d9dc34cced6e7809bc986f7c25205c9335e291cb10f9e2096`. RHDH discovered the temporary dynamic `core.rootConfig` override with the opt-in enabled, then aborted because it had already instantiated that service. With the standard service and ordinary mounted `--config` inputs, the stock image initialized the dynamic probe and served its setup or configured endpoint with HTTP 200. The configured value was visible during feature selection and plugin initialization.

Use the supported mounted configuration path for stock RHDH. A deployment operator materializes the selected revision with the backend plugin's offline config command into a private file. Load the generated config before operator overrides and restart with the configured plugin profile. The fresh profile installs the setup plugin and omits AAP-dependent features. The bundled reference keeps its earlier in-process database reader. The stock experiment verifies the startup mechanism. Production configuration delivery and rollout still require deployment qualification.

The `portal-admin-backend` plugin serves the pre-login wizard under `/api/portal-admin/setup`. It owns the one-time claim, setup validation and Apply. The wizard can open directly before the host has a working sign-in provider. The `aap-app-auth` sign-in extension links to it based on minimal setup status, then takes over for the Phase 4 handoff. Its native app-root wrapper keeps the same setup entry available on RHDH when the host renders its application shell before sign-in. Enable the backend feature and frontend extension with RHDH deployment configuration. The bundled reference backend uses the same plugin entry points. The deployment owns restart, infrastructure values and credentials used to provision the setup feature. Use the plugin deployment profiles to control when AAP-dependent features initialize.

| ADR-003 step           | Proposed behavior                                                                                                                                                                                                                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connect to AAP         | Collect the AAP URL, service token and OAuth client credentials. Check service-token connectivity and authorized organization discovery through the backend. Use the deployment's allowed AAP targets and TLS policy. Keep OAuth verification for interactive sign-in.                         |
| Confirm the portal URL | Show the deployment-provided public URL and exact OAuth callback. Phase 5 confirms them and leaves corrections in deployment configuration.                                                                                                                                                    |
| Select organizations   | Offer the organizations the service token can access. Validate the selection and identity mode together. Persist the mapped AAP owner settings with the connection in the same revision.                                                                                                       |
| Apply and test         | Save one encrypted revision and revoke the setup session in one transaction. Show the pending restart, then check that the selected revision is running. Finish with the existing AAP administrator handoff. Existing sign-in and explicit operator configuration take precedence on upgrades. |

Keep full settings and sync APIs outside the setup session. Retain a retry path and operator recovery when OAuth fails. Registry and SCM configuration remain Day 2. Keep the feature opt-in. See the [Portal Admin deployment steps](../../../workspaces/portal-core/plugins/portal-admin-backend/README.md) for enrollment and projection.

### Phase 5 verification

| Check                 | Result on stock community RHDH 2.1.1                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh setup           | The installed Portal Admin plugin served the wizard without AAP credentials. Chrome completed the four steps over local HTTPS, including callback confirmation, multi-organization selection, and the pending-restart screen. A separate Chrome check followed the native entry from the stock portal to the pending wizard. API checks rejected unauthenticated discovery, out-of-policy targets, unlisted organizations and a consumed setup session. |
| Restart and handoff   | The plugin projected the selected revision to a file with mode `0600`. Stock RHDH loaded it at restart and reported the same revision running. The real Backstage OAuth callback used a loopback AAP fixture. The fixture administrator completed handoff with Portal Settings permissions and read redacted connection settings.                                                                                                                       |
| Preconfigured upgrade | A separate stock instance with a complete operator-file AAP baseline served the app, returned 404 for setup status, and issued a Backstage identity through its configured AAP OAuth client.                                                                                                                                                                                                                                                            |

Passed 8 Portal Admin plugin tests, 52 AAP auth frontend tests, and 99 bundled backend regression tests. Type checking, changed-source lint and formatting passed. Both dynamic artifacts exported. The stock run used isolated local configuration, SQLite, and a synthetic AAP server. Production storage, rolling restart and deployment automation remain in Phase 9.

### One-command local setup and restart

`yarn start:fresh` creates a private profile for the bundled development app with a new Portal Admin SQLite database, stable signing and encryption keys, and a one-time enrollment credential. It starts the existing frontend and backend development entry points on loopback with explicit profile configuration and prints the wizard URL, enrollment token, and OAuth callback. AAP can be offline at startup. The browser collects the gateway URL and all AAP credentials. The launcher takes no AAP URL or credentials.

For this opted-in local profile, the claimed setup session can select an HTTPS gateway in the wizard. Changing the target requires a new connection check. Keep the target fixed for credential forwarding, reject redirects, require the existing origin and enrollment protections, and retain HTTPS verification. Permit loopback HTTP only for local development fixtures. Stock RHDH keeps its operator-managed allowlist and deployment profile.

**ADR-004 deviation.** An opt-in local supervisor replaces the manual restart for `yarn start:fresh`. It observes a saved setup revision, restarts its own development processes once with the same profile, and waits for that revision to report running. The wizard confirms the same revision before offering sign-in. A failed startup stops the attempt and keeps the profile available for explicit resume or existing offline recovery. Plain `yarn start` keeps its current behavior. The Phase 7 design extends supervision to post-setup saves. RHDH rollout automation and recovery qualification remain in Phase 9.

Verified in Chrome that setup opened with AAP offline, a rejected connection left the Portal running, and saving a validated connection triggered exactly one restart into the saved revision. The Backstage OAuth callback and identity refresh succeeded with a synthetic AAP administrator. The setup regression tests rejected a gateway change at Apply without contacting that target and verified the operator-allowlisted path. An injected failure on restart stopped the launcher after one attempt. Explicit resume loaded the preserved revision. Nine Portal Admin tests and 99 bundled backend tests passed. See the [local wizard runbook](local-wizard-runbook.md) for interactive setup and the separate preconfigured upgrade check.

Content Management uses the browser-safe `automation-content-common/adminSettings` entry point for its PAH contribution and editor. The full frontend build includes Content Management. The fresh launcher uses default application discovery, and resuming a profile from the previous launcher removes its generated empty discovery list while keeping the saved revision. Chrome verified that Execution Environments, Collections, and Git repositories appear in the sidebar and render after first-run setup, automatic restart, and AAP sign-in against the fixture.

## Phase 6 administration shell

Keep `/admin/settings` as the native Portal configuration entry point. Show the installed, enabled sections grouped by their owner-declared category. Each section has a deep link that uses its stable contribution ID and works at the host's configured page path. The default opens the first available section. A link to an unknown or disabled contribution shows an unavailable state and the available sections. Mount one editor at a time, and fetch its values only after the page read permission is granted. AAP connection settings appear under Connections and the opted-in Private Automation Hub schedule editor appears under Sync Settings. Other categories appear when their owners contribute an enabled section.

Portal Core owns the page and navigation. `portal-extension-host` groups the existing `AdminSettingsBlueprint` contributions and reuses the shared settings form or the owner's lazy editor. The settings page shows configuration sources, locked values, and pending restart status from `portal-admin-backend`. The backend continues to authorize reads and updates separately, redact credentials, check expected revisions, and enforce configuration ownership. File-configured upgrades retain their existing sign-in and RBAC paths.

Portal configuration and the existing RBAC page remain independently authorized destinations under Administration. Omit the group when neither destination is available. Use native dynamic plugin registration and deployment configuration for the stock RHDH application. Verify the admin shell with the Scaffolder frontend enabled and in a separate test profile with it disabled. This checks that the administration routes, settings operations, and RBAC remain available independently of the Self-service template runner.

Test update, read-only, denied, and RBAC-only identities in navigation, direct links, and authenticated settings requests. Check lazy access to selected editors, removal of the PAH contributor, and that another native owner can contribute through the existing SDK. Verify on an unmodified community RHDH image before proceeding to Phase 7. Additional provider controls and sync behavior belong to Phase 7. Automated RHDH rollout remains in Phase 9.

### Phase 6 verification

The bundled Portal authenticated through the synthetic AAP gateway and opened the AAP and PAH sections from direct links. Chrome observed one settings request per selected editor and an unavailable state for an unknown section. The shell tests covered draft preservation on window focus, rendered without a Scaffolder feature, and discovered a third fixture owner using the same SDK contract. The production frontend build passed.

Stock community RHDH `2.1.1` loaded the Portal dynamic plugins and the projected settings revision. The permission matrix used the stock guest auth module with a backend-issued identity in isolated loopback profiles. A test-only 2.1-compatible dynamic entry point mounted the existing upstream RBAC UI against the stock RBAC backend.

| Fixture role                                                     | Portal configuration                                                                                                                | RBAC                                                                                         |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Settings writer and RBAC administrator                           | Visible in Administration and accessible by direct link. A save returned 200 and showed pending restart. A stale save returned 409. | Visible and accessible by direct link.                                                       |
| Settings reader                                                  | Visible with a read-only editor. The backend returned 403 for an update.                                                            | Hidden. Direct access returned the RBAC forbidden view.                                      |
| RBAC administrator only                                          | Hidden. A direct link showed the unavailable state and the settings API returned 403.                                               | Visible and accessible by direct link.                                                       |
| Neither grant                                                    | Administration was absent. Direct access and backend operations were denied.                                                        | Direct access returned the RBAC forbidden view.                                              |
| Writer with the Scaffolder frontend and PAH contributor disabled | AAP configuration remained visible and editable. The PAH section was omitted.                                                       | RBAC remained accessible. Self-service was absent and `/create` returned the not-found view. |

The stock image includes the Scaffolder backend. The disabled Scaffolder case turns off its native frontend page through deployment configuration. A separate file-configured profile kept sign-in and RBAC with Portal settings opted out. The native AAP OAuth callback also completed in a separate stock experiment, but the stock frontend retained a guest identity. End-to-end stock AAP sign-in remains unqualified. The successful stock permission matrix uses the backend-authenticated test identity described above.

## Phase 7 local design

Use the [SDK apply rules](#apply-rules-and-validation) for two paths. AAP gateway, service token and OAuth settings activate at startup. PAH repository membership and schedules apply to the running Content Management provider. Phase 7 covers the bundled development app. Downstream rollout and production qualification are in [Phase 9](#phase-9-rhdh-rollout-and-recovery).

### Backstage UI for setup and administration

- **`/admin/settings`.** Build the native Portal Core page with Backstage UI (BUI) navigation, form controls, status feedback and dialogs. Adapt the shared `SettingsShell` to render BUI while keeping the existing SDK schemas, validation and lazy custom editor contract. Keep the existing page accessibility and permission checks. Start with this page and the restart confirmation.
- **`/api/portal-admin/setup`.** Package a standalone BUI browser bundle with `portal-admin-backend` and serve its assets from the same origin as the existing wizard route. The wizard opens before sign-in and uses the existing enrollment claim, setup session and setup APIs. It loads its own BUI assets without relying on the host app shell. Verify the bundle under the existing Content Security Policy and same-origin restrictions, including the transition from Apply through restart to sign-in.

### Shared restart confirmation

Show a BUI confirmation dialog before saving an effective change that will trigger an automatic restart. Use the backend's apply and reauthentication information for the proposed edit. Live changes use **Save**. Manual activation saves show **Pending restart** with activation instructions.

> **Restart Portal to apply these changes?**
>
> The Portal may be briefly unavailable while your changes take effect.
>
> **Cancel** · **Save and restart**

Add **“You’ll need to sign in again after the restart.”** when the backend indicates that reauthentication is required. **Cancel** keeps the draft. **Save and restart** sends one request with the expected revision to save the edit and queue activation together. After restart, the sign-in extension owns provider-specific guidance. For effective AAP OAuth changes, `aap-app-auth` guides an administrator through signing in with the updated connection and completing the existing handoff.

### Automatic restart for AAP and OAuth

- Reuse the AAP owner's connection check for changes to the gateway or service token. Apply the deployment's allowed destinations and TLS policy, and verify access to the currently selected organizations before saving a switch to another AAP instance. Keep operator-owned fields read-only. Verify the new OAuth configuration through interactive sign-in after startup.
- In an opted-in `yarn start:fresh` profile, use the [shared restart confirmation](#shared-restart-confirmation). The `portal-admin-backend` save operation commits the encrypted revision, expected revision check, and restart request together. An effective change to a restart-required setting queues one activation. Send the save response before stopping the process so the browser can close after saving.
- Extend `scripts/start-fresh.cjs` to supervise the same profile after setup and after `--resume`. It claims the saved request, stops and starts its own development processes, then waits for the exact revision and application readiness. Persist progress so resuming can reconcile an interrupted attempt. The admin shell shows restart progress. The sign-in extension handles any new OAuth handoff. Plain `yarn start` keeps manual activation.
- Serialize activation per profile and make retries idempotent by revision. Keep the previous working revision available while testing the candidate. If the candidate fails to boot, restore the previous revision and attempt recovery once. If that also fails, stop and surface offline recovery. If startup succeeds but OAuth fails, retain explicit operator recovery to the last revision with a verified sign-in. Boot readiness and OAuth handoff have separate states. A service-token-only change with unchanged effective OAuth settings keeps the existing handoff.

**ADR-004 deviation.** Extend the opt-in local supervisor to post-setup saves. The settings backend records activation requests. The supervisor owns process restarts and rollback for its development profile.

### Live PAH repository and schedule changes

- Content Management owns the authorized save and remove operations and a durable runtime repository list. Keep it independent of the startup revision so a PAH edit can apply while an AAP restart is pending. The `automation-content` editor shows configured sources, active repositories, pending changes and sync status. Preserve the opt-in and operator-owned repository locks.
- Replace the startup-only repository list as the source for Portal-managed syncs. Register the Content Management sync service at startup with the existing catalog module. It reconciles the saved repository state and coordinates scheduled and manual sync through the same active list. Use stable repository identities and preserve or explicitly migrate catalog ownership for existing sources. Migrate existing saved schedules without creating duplicate providers or dropping legacy or split source configuration.
- Adding a repository queues its first sync and enables its schedule. Editing the interval or timeout updates future runs. Removing a repository blocks new runs and prevents work already in flight from publishing stale results. Then reconcile the catalog entries owned by that repository, preserving entries owned by other sources. Removal operates on the Portal sync source and its catalog entries. A failed fetch keeps the last successful catalog data and surfaces a sync error.
- Persist the applied version separately from the saved version. Reconcile after a process restart or missed notification and retry idempotently. Show whether the new repository list and schedule are active separately from the outcome of the latest content fetch.

### Phase 7 verification gates

| Check                        | Required evidence                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| BUI and restart confirmation | The standalone wizard opens before sign-in under the existing Content Security Policy and completes setup and handoff. Check keyboard and focus behavior in the settings dialog. Cancel preserves the draft without saving or restarting. Confirm submits once. Verify the generic warning with AAP and a fixture owner, and check that live and manual saves skip the dialog. |
| SDK apply rules              | A third owner can bind authorized operations through the shared SDK path. Unknown apply metadata fails validation, required values are checked on the server, stored secrets survive blank edits, and a live save leaves a pending startup revision alone.                                                                                                                     |
| AAP and OAuth activation     | On a resumed local profile, an authorized save restarts once and the expected revision serves traffic. Gateway and service token changes reach the real consumers. The AAP sign-in extension shows the guidance for a new administrator handoff when OAuth changes. Exercise stale editors, duplicate requests, failed startup, failed handoff and rollback.                   |
| PAH add, edit and remove     | An added repository syncs, changed schedules take effect, and removals stop future work and clear only the removed source's catalog entries. Verify the backend process remains running, including when removal races with an in-flight fetch.                                                                                                                                 |
| Compatibility and recovery   | Exercise operator-locked values, prior saved revisions, legacy and split roots, disablement and re-enable, interrupted reconciliation, and repeat startup. Verify repository ownership, schedules and unrelated sources through migration.                                                                                                                                     |

### Initial Phase 7 local verification

The BUI administration page and editors passed browser checks for AAP sign-in, deep links, and saving AAP and PAH edits with manual activation. The backend preview validated the proposed edit and revision without saving. An automatic-restart fixture verified the generic confirmation, optional reauthentication notice and draft preservation on cancel. The frontend tests verified a single confirmed submission. The local supervisor integration, live PAH reconciliation and standalone BUI wizard are pending.

## Phase 9 RHDH rollout and recovery

Enable automatic startup activation through dynamic plugins and supported deployment configuration on unmodified RHDH. An operator-enabled deployment component consumes the saved revision request. Use the existing `settings:project` command to produce a private, versioned config input for that revision. Verify it matches the request before rollout and load operator overrides last. On OpenShift use the deployment's existing Operator, Helm or GitOps workflow to mount the generated configuration as a secret and roll out the workloads. On RHEL stage the private config atomically and restart the managed Portal service. Give the deployment component authority scoped to the Portal deployment and its configuration. The plugin records requests and reports status.

**ADR-004 deviation.** Deployment tooling owns process and rollout control. Start with a rollout that serves one OAuth configuration at a time. Qualify overlapping replicas separately because the current auth lifecycle uses a shared configuration generation. Verify the exact running revision and readiness, retain the prior configuration for rollback, and qualify end-to-end AAP browser sign-in before enabling automatic OAuth activation. Include interrupted or failed rollout, PostgreSQL readiness, file-configured upgrades and recovery in the deployment matrix.

Verify that the exported backend plugin serves the standalone BUI wizard and its assets before sign-in, and that the Portal Core dynamic frontend renders the BUI settings page and restart dialog on unmodified RHDH. Qualify BUI dependencies and styling on the target image through plugin packaging and deployment configuration.

## Ownership and package boundaries

Paths below are relative to `workspaces/`. The `portal-admin-backend` is the only new plugin package. It exports the bundled early reader and the deployment-side projection command for stock RHDH.

| Area                                     | Owner                                                                           | Responsibility and change from PR #222                                                                                                                                                                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Administration shell                     | `portal-core/plugins/portal-core` and `portal-extension-host`                   | Own native pages, permission-aware navigation, BUI settings and shared restart confirmation. Reuse the RBAC extension and keep setup independent of Scaffolder.                                                                                                 |
| Shared settings service and setup wizard | `portal-core/plugins/portal-admin-backend`                                      | Serve the standalone BUI setup wizard. Own setup state, migrations, startup revisions, authorization, REST/OpenAPI, CLI and durable activation requests. Export the bundled early reader and the stock RHDH file projection separately from the runtime plugin. |
| SDK                                      | Existing `portal-core/plugins/` SDK packages listed below                       | Connect native discovery to authorized owner operations and report validation and apply status. Keep implementation imports in composition roots.                                                                                                               |
| Sign-in                                  | `aap/plugins/aap-app-auth` and `aap/plugins/auth-backend-module-rhaap-provider` | Own AAP-specific sign-in and handoff guidance. Preserve configured OAuth behavior and enforce local access on the server.                                                                                                                                       |
| AAP                                      | `aap/plugins/aap-node`, `aap-backend` and `catalog-backend-module-aap`          | Own connection validation, organization discovery, identity and template configuration, and existing sync endpoints.                                                                                                                                            |
| Content Management                       | `content-management/plugins/catalog-backend-module-content` and owner frontend  | Own PAH and Git discovery, repository schedules and SCM forms. Apply live PAH repository changes in the running catalog provider and verify each saved control reaches its consumer.                                                                            |
| Other owners                             | `content-development/` and `compliance/`                                        | Content Development owns EE Builder controls. Compliance can contribute its own editor and persistence through the same shell.                                                                                                                                  |

Portal Core already owns pages and native contributions. A dedicated backend gives setup and recovery a reusable owner across the bundled app and RHDH. Adding this lifecycle to `portal-operations-backend` would couple pre-login configuration to organization-aware dispatch and entitlements. Keep health aggregation and existing catalog execution with their current owners. Reuse shared SDK libraries instead of introducing another common package.

## SDK contract for plugin owners

The [existing settings declaration](../../../workspaces/portal-core/plugins/portal-extension-common/src/manifest.ts) already supplies an ID, title, category, JSON Schema, optional UI schema and get/save operation IDs. `PluginManifest.settings` accepts one optional contribution. Preserve that shape and evaluate multiple sections through a backward-compatible extension only if the owner examples need it.

The [existing SettingsShell](../../../workspaces/portal-core/plugins/portal-extension-host/src/SettingsShell.tsx) renders RJSF forms and handles load, validation, save, reset and whole-form read-only mode. The [native contribution provider](../../../workspaces/portal-core/plugins/portal-extension-host/src/nfs/createPortalContributionProvider.ts) collects settings declarations. The current admin API wires AAP and PAH explicitly. Phase 7 adds trusted owner bindings for validation and apply behavior so future contributors can register their own operations without adding section-specific branches to the host.

| Package                      | Proposed responsibility                                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `portal-extension-common`    | Keep `SettingsContribution` and `PluginManifest.settings` compatible. Add versioned apply metadata and status types for the shell.                                                                     |
| `portal-extension-api/alpha` | Expose a native `AdminSettingsBlueprint` that carries the existing declaration and optionally loads an owner editor.                                                                                   |
| `portal-extension-host`      | Collect contributions, derive owner identity from native registration and bind operations to `SettingsShell`. Present field-level locks, secret presence and the apply status returned by the backend. |
| `portal-plugin-sdk`          | Supply reusable widgets and source indicators for the shell and custom editors.                                                                                                                        |
| `portal-plugin-node`         | Reuse backend registration and authorization contracts where applicable. Bind host-wide operation IDs to trusted owner validators and apply handlers.                                                  |

### Apply rules and validation

The owner declares apply behavior for each writable setting or group that must be saved atomically. Declare it on the trusted backend registration. The shell uses the authorized response to label the action and show status. The backend determines the effective changes after applying source precedence and merging the edit. An unchanged effective value requires no activation. Preserve the existing apply behavior for compatible declarations that lack the new metadata. Reject unknown behavior or an unbound handler on a new declaration.

- **Restart required.** Use this for settings consumed at startup. Save them in the host startup revision and apply them when the target process loads that revision. AAP gateway, service token and OAuth settings use this path. Automatic restart requires deployment opt-in. Otherwise show **Pending restart** with the configured activation instructions.
- **Apply live.** Use this when a running owner service can consume the change. The owner saves the desired state, applies it and reports the active version. The shell can show **Saved**, **Applying**, **Active** or **Apply failed**. PAH repository membership and scheduling use this path. A live change must neither queue a Portal restart nor activate an unrelated pending startup revision.

Declare required fields in the owner's JSON Schema and enforce them again in the backend against the complete effective configuration. Validate dependencies and conditional requirements with the owner validator. A configured secret satisfies a required value without returning the secret to the browser. An omitted secret in a partial edit preserves that value. The initial setup form requires credentials with no saved or operator-provided value.

### Operation scope and storage

The [operations router](../../../workspaces/portal-core/plugins/portal-operations-backend/src/router.ts) requires user credentials and `subject.entityRef`. Reuse it for authenticated settings with a real entity subject. For host-wide settings, evaluate binding the same operation IDs to authorized handlers in the admin backend. Keep initial setup on its restricted backend API. Preserve the existing entity checks and reject fabricated subjects, arbitrary handler URLs and unregistered operation IDs.

Owners choose a standard form or lazy custom editor independently of their storage model.

- **Host-managed settings** participate in startup configuration. The owner declares stable namespaced IDs, schema version, allowed destinations, secret fields, permissions, validation, migration and apply behavior. The shared service enforces ownership, source locks, transactions and revision history.
- **Plugin-managed settings** use the owner’s authenticated API, validation, database and apply rules. The shell supplies discovery and navigation. A plugin may opt into headless management through an explicit adapter. Expose its transaction and recovery limits to callers. Reject atomic imports spanning independent stores unless a shared transaction is supported.

Default to host-wide settings. Require explicit scope and server-enforced access checks before exposing organization-specific values. Check view and edit permissions separately on each request, including direct routes and CLI calls. Frontend metadata cannot authorize a write. Reject duplicate IDs, overlapping ownership, unknown versions and claims on infrastructure keys.

Follow [ADR-010](../../../docs/adrs/common/010-plugin-factory-composability.md) and [ADR-011](../../../docs/adrs/common/011-plugin-factory-config-namespace.md). Use native `./alpha` extensions and trusted capability enablement. The [development profile loader](../../../workspaces/portal-core/packages/app/src/composition.ts) selects packages for testing. Enforce actual enablement in frontend composition and backend registration. Document any required `app.extensions` overrides. Prove a third contributor can register without editing the host implementation before stabilizing the SDK.

Use Compliance retention as the candidate third-owner check. The [settings route](../../../workspaces/compliance/plugins/compliance-backend/src/routes/health.ts) updates in-memory state, while [scheduled cleanup](../../../workspaces/compliance/plugins/compliance-backend/src/plugin.ts) uses the value read at startup. Compare the editor, manual cleanup, scheduled cleanup and behavior after restart. Document the owner’s persistence and apply semantics before presenting the setting as durable.

## Startup, persistence and rollback

### Break the startup dependency cycle

1. Read deployment configuration and trusted installation metadata before constructing `rootConfig`. Proposed input is a versioned manifest of installed owners, enabled namespaces, approved paths, shared-record ownership and supported schema versions. Generate it from owner declarations at build or installation time. Verify how RHDH supplies and updates it. Keep it independent of runtime callbacks and editable settings.
2. Use a minimal bootstrap connection to read the selected revision. Store validated settings in their destination Backstage shape, using scalar rows and versioned JSON for nested values. Only inject approved paths for installed, enabled owners. Preserve inactive records. Quarantine incompatible revisions and report the affected owner.
3. Merge sources, decrypt authorized secret fields server-side, then initialize consumers. Runtime registration supplies editors, validators and API metadata. Check its version against the startup contract before permitting writes. Apply the Phase 0.5 startup matrix before entering setup. Verify operator configuration and prior installation state independently of the settings tables.
4. Keep startup loading independent of whether the first-run wizard is visible. Turning off onboarding after completion must preserve active settings. Test legacy installations with the entire feature disabled.

### Source ownership and credentials

Proposed precedence, highest first, is explicit deployment/environment overrides, explicit operator files, database settings, then product defaults. Preserve ADR-001’s file-over-database rule. Decide how to identify each layer before merging. Test resolved and unresolved YAML placeholders, empty values, bundled defaults, explicit false values and removal of overrides. Show source and editability consistently across GUI, CLI and API. Retain `file`, `database` and `default` source categories and distinguish environment overrides in origin details.

Keep infrastructure credentials, TLS, database connection, deployment wiring and runtime settings under operator control. For shared arrays such as `integrations.github`, use stable record identities, preserve unrelated entries and reject conflicting ownership. Allow whole-list replacement only for exclusively owned lists. Cover partial edits, deletion and migration with mixed file and database sources.

Encrypt secrets at rest with AES-256-GCM and deployment-provided `BACKEND_SECRET` per ADR-001. Define key rotation and recovery for retained revisions. Omitted or blank secret edits preserve the existing credential, including standalone PAH. Clearing requires an explicit authorized action. Return presence indicators and redact exports, diagnostics, audit records and validation errors. Verify an export can be reimported without erasing credentials.

### Saved and running revisions

For startup settings, use draft → validated → pending restart → restarting → running. Check the expected revision and commit settings, the activation request, setup transitions and audit metadata transactionally. Run restart coordination after commit and make retries idempotent. Report both saved and running revisions. Promote only after the intended process or rollout reports its revision and required health checks pass. Record any required OAuth handoff separately.

On failed startup, retain the failed revision for correction and restore the previous working revision through a controlled restart. Provide an offline recovery path for startup and sign-in failures. If no prior revision exists, restore the verified file baseline where available. Follow the Phase 0.5 recovery rules otherwise. For live settings, the owner tracks saved and applied versions and retries against its own consumer. Test interrupted writes, stale editors, repeated apply, partially updated replicas and rollback after schema changes.

## Authentication and onboarding

| State        | Access and transition                                                                                                                                                                                                             |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unconfigured | An operator-provisioned credential establishes a setup-only session. Restrict access to setup status, validation and ending the session. Use a single active claim with expiry and transactional conflict detection.              |
| Configured   | After apply and restart, offer explicit AAP OAuth and restricted local recovery. Verify OAuth and administrative access against the running OAuth configuration before revoking the current recovery access.                      |
| Ready        | Use normal AAP sign-in for onboarded deployments. Revoke bootstrap sessions, reject local refresh and preserve normal logout.                                                                                                     |
| Recovery     | A deployment operator issues a separate temporary credential. Audit claims and closure, bound the session lifetime and revoke it on handoff or exit. Use offline deployment tooling when the portal or its database cannot start. |

Keep public status minimal. Enforce transitions and refresh checks server-side. Test invalid credentials, expired sessions, two administrators racing setup, failed OAuth and successful retry, revoked access and AAP downtime. Verify the auth cache behavior described in ADR-004 against the current provider before claiming restart-free changes.

The wizard follows ADR-003. Connect to AAP using the URL, service token, OAuth credentials and TLS preference. Confirm the deployment-derived `backend.baseUrl` using the OpenShift Route, VM address or managed metadata. Permit setup-only corrections where supported and verify the callback URL. Select authorized AAP organizations, then apply and test. Defer registry and SCM configuration to Day 2.

## Day 2, sync and headless management

- **Connections and Sync Settings.** Map `ansible.rhaap` and `auth.providers.rhaap.<environment>` through owner schemas, including separate OAuth host settings where configured. Validate organization names and `multiOrgEnabled` together. Test single-to-multiple organization transitions, removed organizations, namespace changes, identity ownership, existing catalog entities and RBAC under the [multi-org ADR](../../../docs/adrs/common/026-multi-org-architecture-overview.md).
- **Catalog compatibility.** Honor `catalog.providers.aap` and `catalog.providers.content` with their existing `catalog.providers.rhaap` fallback. Detect conflicts before introducing a new root. Preview and migrate complete affected provider definitions together. Test legacy-only, split, mixed and partially migrated configurations for lost schedules, identities or sources.
- **SCM Integration, EE Builder and Advanced.** Wire PAH inherited and standalone credentials, repositories, GitHub/GitLab sources, branches, tags, depth and schedules to real consumers. Keep SCM discovery and login credentials distinct. Expose public registry options only where supported. Map the ADR-002 inventory to owners and mark GUI, CLI and API coverage.
- **Manual sync.** Reuse catalog POST routes under `/ansible/sync/` for `from-aap/orgs_users_teams`, `from-aap/job_templates`, `from-aap/content` and `from-scm/content`. Use existing controls and caller credentials. Preserve catalog superuser checks separately from settings write access. Follow [ADR-024](../../../docs/adrs/host/024-sync-ux-backstage-signals.md) for all configured organizations, shared Signals state and backend admission. Verify subscription before snapshot, stale-response ordering, reconnect reconciliation and concurrent triggers across sessions and supported pods. Track missing catalog behavior with its owning module.
- **CLI and API.** Cover status, connections, setup, validation, apply, local-admin recovery, reset, selective clear, redacted inspection and YAML import/export. Validate the full host-managed batch before committing. Separate setup reset from data deletion and require explicit destructive intent. Document offline operator authentication and audit recovery actions.
- **Qualification.** Run affected workspace tests, lint, type checks and local end-to-end flows. Verify the opt-in supervisor for fresh setup and post-setup AAP edits, live PAH changes, and manual activation for the ordinary development entry point. Run rollout, production database and stock RHDH compatibility checks in Phase 9. Publish deployment-specific instructions only after verification.

## Decisions to close before implementation commitments

Phase 0 must establish the supported early loading mechanism, manifest trust and delivery, database identity, override semantics, upgrade detection, setup permission boundaries and operation bindings for host-wide settings. Before enabling setup, agree on the deployment-specific bootstrap identity, recovery procedure and administrator verification criteria. Before publishing the SDK, agree on schema compatibility, shared-record ownership and the limits of plugin-managed imports. Record these decisions alongside the experiments and revisit the package split if the host cannot load the early reader.
