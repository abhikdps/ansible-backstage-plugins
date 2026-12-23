# Phase 0 onboarding validation

**2026-12-23** · `feat/portal-admin-onboarding` · source baseline `51e3fa64`

I ran all five checks locally against the bundled backend, the installed Backstage libraries, and temporary fixtures. The results support a local startup and settings prototype. The Phase 0 gate remains open for setup-session authorization, RHDH loading order, and the admin lifecycle checks that require the proposed implementation. [Full implementation plan](plan.md)

| Check | Result | Main evidence |
| --- | --- | --- |
| 0.1 Boot without AAP | Startup blocker confirmed | Three registered components failed before the backend became ready. |
| 0.2 Restart persistence | Local feasibility demonstrated | A root config factory read persistent SQLite. Real AAP and PAH readers saw the saved values after restarting. |
| 0.3 Existing settings SDK | Native composition demonstrated | The current manifest shape and form rendered and worked with a temporary native adapter and fixture handlers. |
| 0.4 Contributor independence | Frontend feasibility demonstrated | The first contribution loaded with the second enabled, absent, or disabled. |
| 0.5 Upgrade compatibility | Existing startup baselines established | Legacy and split file profiles each returned readiness 200 and OAuth start 302 on two boots. |

## 0.1 Boot without AAP and setup permissions

I started the existing backend entry point on loopback with the bundled config, synthetic local signing configuration and no AAP URL, service token or OAuth credentials. The HTTP listener opened, then catalog modules `rhaap-user-provisioner` and `aap` failed on the missing base URL. Compliance also failed because it requires a URL and token. The auth plugin logged that it skipped the unconfigured AAP provider. Scaffolder and the other modules could begin initialization, but the backend reported startup failure. The listener opening is insufficient as a readiness check. [Backend composition](../../../workspaces/portal-core/packages/backend/src/index.ts) · [Compliance service](../../../workspaces/compliance/plugins/compliance-backend/src/service/ComplianceService.ts)

The default RBAC config lists `user:default/admin` under superusers. The current host has no setup session or setup-only routes to measure directly. For Phase 1, gate AAP-dependent initialization on the explicit fresh-setup state and keep existing configured startup. Use a setup identity with server-enforced limited access. Make denial of ordinary admin changes, sync and Scaffolder actions, and loss of access after setup, part of the first bootstrap integration test. [Default RBAC config](../../../app-config.yaml)

## 0.2 Settings persist across fresh processes

A disposable writer used the installed Backstage `DatabaseManager` with `better-sqlite3` and a connection directory. Backstage resolved the test plugin ID `portal-admin` to `portal-admin.sqlite` inside that directory. A separate process opened that same file read-only from a Backstage `core.rootConfig` factory, then initialized a consumer that called the actual AAP and PAH config readers. Each row below ran in its own process.

| Startup input | AAP organization | PAH repository |
| --- | --- | --- |
| Saved settings | `databaseorg` | `database-repo` |
| Same database with explicit operator file | `fileorg` | `file-repo` |
| Operator override removed | `databaseorg` | `database-repo` |

The probe used only synthetic, non-secret setting values in the database. It establishes local root config composition, file precedence for the exercised keys, and the physical SQLite identity. Production migrations, PostgreSQL identity, recovery CLI behavior, source labels and shared-array merge rules still need validation. Derive database identity from the operator config and explicit plugin overrides. The filename above is the observed default for this fixture.

Red Hat documents installing core-service overrides as backend features and using a service-specific opt-in, including a documented `core.rootConfig` override in RHDH 1.5. The exact RHDH 2.1 load order and trusted metadata delivery remain unverified. Both local container daemons were unavailable during the check. Before fixing the package boundary, verify that a 2.1 feature can supply the factory and that its pre-start metadata is available before the effective root config is in use. [Red Hat core-service override documentation](https://docs.redhat.com/en/documentation/red_hat_developer_hub/1.5/pdf/configuring_dynamic_plugins/Red_Hat_Developer_Hub-1.5-Configuring_dynamic_plugins-en-US.pdf#page=49) · [RHDH 2.1 dynamic plugin deployment](https://redhat-developer.github.io/red-hat-developers-documentation-rhdh/release-2.1/extend_develop-and-deploy-plugins-in-rhdh/)

## 0.3 Existing SDK through a native page

A temporary native extension carried existing-format settings declarations into the real `SettingsShell`. Four probe tests covered loading two sections, rejecting invalid data, saving, resetting, showing a read-only section, isolating a missing operation handler, and dropping an absent or disabled section. The handlers and read-only decision were fixtures. The separate startup probe exercised the real AAP and PAH readers. The write from the shell to the authorization layer and through persistence to those consumers still needs a product integration test. [Settings manifest](../../../workspaces/portal-core/plugins/portal-extension-common/src/manifest.ts) · [SettingsShell](../../../workspaces/portal-core/plugins/portal-extension-host/src/SettingsShell.tsx)

The existing router suite passed. Its operation endpoint authenticates a user and requires a real entity reference before dispatch. Keep that contract for entity-scoped operations. Let a host-wide settings binding resolve registered operations under admin authorization, and keep setup on its restricted API. Native provider collection, server-enforced view and edit checks, field-level source locks, and permission-aware secret handling remain implementation work. When rendering concurrent forms, verify distinct field IDs. The probe showed repeated RJSF field IDs across two mounted forms. [Operations router](../../../workspaces/portal-core/plugins/portal-operations-backend/src/router.ts)

## 0.4 Contributor removal and disablement

I rendered the temporary host with the Content settings feature present, excluded, and marked disabled in the native extension tree. With the feature excluded or disabled, the AAP form rendered, the Content section was absent and its load handler had no calls. The enabled case rendered both sections. The existing development composition and packaging tests also passed. [Source composition test](../../../workspaces/portal-core/packages/app/src/composition.test.tsx) · [Development packaging tests](../../../scripts/portal-development.test.cjs)

This exercises native feature omission. Qualification still needs a build with the package physically absent, direct checks of backend routes and writes, and proof that scheduled tasks and injected settings follow the same enablement decision. Re-enabling must validate stored settings against the active schema before reuse.

## 0.5 Upgrade compatibility

I ran the existing bundled backend with synthetic file-configured AAP and OAuth values in both the legacy catalog root and a split catalog configuration. Each profile returned readiness HTTP 200 and AAP OAuth start HTTP 302 on its first measured boot and on repeat startup. The fixture AAP target was deliberately unreachable on loopback. Catalog sync reported connection failure while the configured auth entry point remained available. Use configured state and provenance to distinguish a fresh deployment from an upgrade. A failed connection or empty settings tables alone cannot make that decision. [Catalog compatibility tests](../../../workspaces/portal-core/packages/backend/src/catalogConfigCompatibility.test.ts) · [Owner config readers](../../../workspaces/portal-core/packages/backend/src/catalogOwnerConfigReaders.test.ts)

These are pre-migration baselines. OAuth callback, effective admin membership and successful live sync require an AAP test instance. Migration, explicit adoption of existing settings, startup with saved revisions, inaccessible settings storage and rollback still need the proposed lifecycle. Use the baselines in the Phase 0.5 matrix as upgrade fixtures. Preserve explicit file ownership, and leave setup access closed on ambiguous or previously configured deployments.

## Tests and Phase 1 decision

Existing suites passed across backend composition and config compatibility (35), AAP catalog config (18), Content Management cutover and readers (23), the settings shell and native host composition (31), operations routing (13), source-app composition (13), and development packaging (31). The temporary settings probe added four passing checks. The bundled-backend and SQLite process probes were separate from these 168 checks.

Review the fresh-start gating and least-privilege setup design before approving Phase 1. Carry the file-configured baselines forward as regression fixtures. Keep RHDH startup qualification, production database migrations, and the final SDK contract open until their respective checks pass.
