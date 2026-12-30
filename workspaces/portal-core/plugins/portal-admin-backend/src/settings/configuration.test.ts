/** @jest-environment node */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  aapSettingsOwner,
  aapSetupProfile,
} from '@ansible/aap-node/setupSettings';
import { contentManagementSettingsOwner } from '@ansible/backstage-plugin-catalog-backend-module-content/setupSettings';
import {
  portalSettingsReadPermission,
  portalSettingsUpdatePermission,
} from '@ansible/portal-extension-common';
import type { SettingsRevision } from '@ansible/portal-plugin-node';
import {
  createServiceFactory,
  type BackstageUserPrincipal,
} from '@backstage/backend-plugin-api';
import {
  mockCredentials,
  mockServices,
  startTestBackend,
  type TestBackend,
} from '@backstage/backend-test-utils';
import { ConfigReader } from '@backstage/config';
import { StaticConfigSource } from '@backstage/config-loader';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import request from 'supertest';
import { parse, stringify } from 'yaml';
import { createSetupSessions } from '../setup/sessions';
import {
  createRunningSettingsPlugin,
  loadPortalBoot,
  portalBootRef,
  verifyPortalSettings,
  withSettingsDatabase,
} from './bootstrap';
import {
  migrateSettings,
  readRevision,
  readSelection,
  saveAdminRevision,
  saveSetupRevision,
} from './store';

const run = promisify(execFile);
const aap = {
  baseUrl: 'https://aap.example.test',
  token: 'fixture-service-secret',
  clientId: 'portal-client',
  clientSecret: 'fixture-oauth-secret',
};
const feedback = 'ansible.feedback';
const hub = 'ansible.automation-hub-shortcut';
const pah = 'automation-content.pah-repository';
const user = mockCredentials.user.header();
const ciPrincipal = mockCredentials.service('external:settings-ci', {
  permissionNames: [
    portalSettingsReadPermission.name,
    portalSettingsUpdatePermission.name,
  ],
});
const ci = mockCredentials.service.header({
  targetPluginId: 'portal-admin',
  onBehalfOf: ciPrincipal,
});
const registration = {
  profile: aapSetupProfile,
  owners: [aapSettingsOwner, contentManagementSettingsOwner],
};
const cli = resolve(__dirname, '../../bin/portal-settings.cjs');
const recover = resolve(
  __dirname,
  '../../../../packages/backend/scripts/recover-settings.cjs',
);

function manifest(sections: Record<string, object>) {
  return { version: 1, sections };
}

const logger = mockServices.logger.mock();
let scratch: string;
let key: Buffer;
let oldKey: string | undefined;
const backends = new Set<TestBackend>();

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'portal-settings-cli-'));
  oldKey = process.env.BACKEND_SECRET;
  key = randomBytes(32);
  process.env.BACKEND_SECRET = key.toString('base64');
});

afterEach(async () => {
  try {
    await Promise.all([...backends].map(backend => backend.stop()));
  } finally {
    backends.clear();
    if (oldKey === undefined) delete process.env.BACKEND_SECRET;
    else process.env.BACKEND_SECRET = oldKey;
    await rm(scratch, { recursive: true, force: true });
  }
});

async function instance(
  name: string,
  { fileBaseline = false, lockFeedback = false, approved = true } = {},
) {
  const directory = await mkdtemp(join(scratch, `${name}-`));
  await writeFile(join(directory, 'portal-admin.sqlite'), '', { mode: 0o600 });
  const data = {
    app: { baseUrl: 'http://127.0.0.1:3000' },
    auth: {
      environment: 'development',
      ...(fileBaseline && {
        providers: {
          rhaap: {
            development: {
              host: aap.baseUrl,
              clientId: aap.clientId,
              clientSecret: aap.clientSecret,
            },
          },
        },
      }),
    },
    backend: {
      baseUrl: 'http://127.0.0.1:7007',
      database: {
        client: 'better-sqlite3',
        connection: ':memory:',
        plugin: {
          'portal-admin': {
            connection: { directory, filename: 'portal-admin.sqlite' },
          },
        },
      },
    },
    permission: { enabled: true },
    ansible: {
      ...(fileBaseline && {
        rhaap: { baseUrl: aap.baseUrl, token: aap.token },
      }),
      ...(lockFeedback && { feedback: { enabled: false } }),
      ...(approved && {
        automationHubSettings: {
          approvedEndpoints: [
            {
              id: 'team-hub',
              label: 'Team Hub',
              url: `https://${name}.example.test/hub`,
            },
          ],
        },
      }),
      portal: {
        settings: {
          enabled: true,
          pah: { enabled: true },
          cli: {
            serviceAccounts: [
              {
                subject: 'external:settings-ci',
                sections: [feedback],
                edit: true,
              },
            ],
          },
        },
      },
    },
  };
  const configPath = join(directory, 'app-config.yaml');
  await writeFile(configPath, stringify(data), { mode: 0o600 });
  const database = <T>(
    operation: Parameters<typeof withSettingsDatabase<T>>[2],
  ) => withSettingsDatabase(new ConfigReader(data), logger, operation);
  if (!fileBaseline)
    await database(async db => {
      await migrateSettings(db);
      await db.transaction(transaction =>
        saveSetupRevision(
          transaction,
          'development',
          {
            version: 2,
            aap: { ...aap, token: `${name}-${aap.token}` },
          },
          key,
        ),
      );
    });

  async function start(supervised = false) {
    const boot = await loadPortalBoot(
      StaticConfigSource.create({ context: 'app-config.yaml', data }),
      logger,
      registration,
    );
    const permissions = mockServices.permissions.mock();
    permissions.authorize.mockImplementation(async (queries, options) => {
      const principal = options?.credentials?.principal as
        | BackstageUserPrincipal
        | undefined;
      return queries.map(({ permission }) => ({
        result:
          principal?.type === 'user' &&
          (principal.userEntityRef !== 'user:default/reader' ||
            permission.name === portalSettingsReadPermission.name)
            ? AuthorizeResult.ALLOW
            : AuthorizeResult.DENY,
      }));
    });
    const defaultHttpAuth = mockServices.httpAuth({
      pluginId: 'portal-admin',
      defaultCredentials: mockCredentials.none(),
    });
    const httpAuth = mockServices.httpAuth.mock({
      credentials: async (incoming, options) => {
        const credentials = await defaultHttpAuth.credentials(
          incoming,
          options,
        );
        if (incoming.headers.authorization === ci) {
          // The mock token serializes the subject but omits its access restrictions.
          Object.assign(credentials.principal as object, {
            accessRestrictions: ciPrincipal.principal.accessRestrictions,
          });
        }
        return credentials;
      },
    });
    const backend = await startTestBackend({
      features: [
        createServiceFactory({
          service: portalBootRef,
          deps: {},
          factory: () => boot,
        }),
        supervised
          ? createRunningSettingsPlugin(boot, true)!
          : verifyPortalSettings,
        mockServices.rootConfig.factory({ data: boot.config.get() }),
        httpAuth.factory,
        permissions.factory,
      ],
    });
    backends.add(backend);
    const address = backend.server.address();
    if (!address || typeof address === 'string')
      throw new Error('Test backend has no TCP port.');
    const api = (action: string, body = {}, authorization = user) =>
      request(backend.server)
        .post(`/api/portal-admin/configuration/v1/${action}`)
        .set('Authorization', authorization)
        .send(body);
    const command = (...args: string[]) =>
      run(
        process.execPath,
        [cli, ...args, '--url', `http://127.0.0.1:${address.port}`],
        {
          env: {
            ...process.env,
            PORTAL_SETTINGS_TOKEN: mockCredentials.user.token(),
          },
        },
      );
    return {
      api,
      command,
      boot,
      stop: async () => {
        await backend.stop();
        backends.delete(backend);
      },
    };
  }
  return { start, database, configPath };
}

it('exports and imports a cross-owner YAML file through the CLI, preserving target credentials and repository inheritance', async () => {
  const source = await instance('source');
  const origin = await source.start();
  const file = join(scratch, 'desired.yaml');
  await writeFile(
    file,
    stringify(
      manifest({
        [feedback]: { enabled: true },
        [hub]: { endpoint: 'team-hub' },
        [pah]: {
          enabled: true,
          frequency: 90,
          timeout: 12,
          repositories: [
            { name: 'certified' },
            { name: 'validated', frequency: 180, timeout: 20 },
          ],
        },
      }),
    ),
  );
  const plan = JSON.parse((await origin.command('plan', '-f', file)).stdout);
  expect(plan).toMatchObject({ mode: 'manual-restart', requiresSignIn: false });
  expect(plan.changes).toHaveLength(3);
  const saved = JSON.parse(
    (
      await origin.command(
        'apply',
        '-f',
        file,
        '--expect-revision',
        plan.expectedRevision,
      )
    ).stdout,
  );
  expect(saved).toMatchObject({ mode: 'manual-restart', pendingRestart: true });
  expect(JSON.parse((await origin.command('status')).stdout)).toMatchObject({
    runningRevision: plan.expectedRevision,
    selectedRevision: saved.revision,
  });
  const exported = (await origin.command('export')).stdout;
  expect(exported).not.toMatch(
    /fixture-service-secret|fixture-oauth-secret|source.example.test/,
  );
  expect(parse(exported).sections[pah].repositories).toEqual([
    { name: 'certified' },
    { name: 'validated', frequency: 180, timeout: 20 },
  ]);
  await writeFile(file, exported);
  const target = await instance('target');
  const destination = await target.start();
  const targetPlan = JSON.parse(
    (await destination.command('plan', '-f', file)).stdout,
  );
  const imported = JSON.parse(
    (
      await destination.command(
        'apply',
        '-f',
        file,
        '--expect-revision',
        targetPlan.expectedRevision,
      )
    ).stdout,
  );
  const repeated = JSON.parse(
    (
      await destination.command(
        'apply',
        '-f',
        file,
        '--expect-revision',
        imported.revision,
      )
    ).stdout,
  );
  expect(repeated).toMatchObject({ mode: 'none', revision: imported.revision });
  expect((await destination.command('export')).stdout).toBe(exported);
  await destination.stop();

  const active = await target.start();
  expect(active.boot.revision).toBe(imported.revision);
  expect(active.boot.config.getString('ansible.automationHub.baseUrl')).toBe(
    'https://target.example.test/hub',
  );
  expect(active.boot.config.getString('ansible.rhaap.token')).toBe(
    `target-${aap.token}`,
  );
  expect(
    active.boot.config.getString(
      'auth.providers.rhaap.development.clientSecret',
    ),
  ).toBe(aap.clientSecret);
  const cleared = JSON.parse(
    (
      await active.command(
        'clear',
        '--section',
        feedback,
        '--field',
        'enabled',
        '--expect-revision',
        imported.revision,
      )
    ).stdout,
  );
  expect(cleared.pendingRestart).toBe(true);
  expect(
    parse((await active.command('export')).stdout).sections[feedback],
  ).toBeUndefined();
  expect(
    JSON.parse((await active.command('inspect', '--section', feedback)).stdout)
      .sections[feedback].values,
  ).toEqual({ enabled: false });
});

it('rejects the entire batch on bad values, stale revisions or unauthorized sections', async () => {
  const target = await instance('validation');
  const { api, boot, command } = await target.start();
  const file = join(scratch, 'duplicate.yaml');
  await writeFile(
    file,
    'version: 1\nsections:\n  ansible.feedback:\n    enabled: true\n    enabled: false\n',
  );
  await expect(command('plan', '-f', file)).rejects.toMatchObject({
    stderr: expect.stringContaining('duplicate keys'),
  });
  const desired = {
    expectedRevision: boot.revision,
    manifest: manifest({ [feedback]: { enabled: true } }),
  };
  await api('apply', {
    ...desired,
    manifest: manifest({
      [feedback]: { enabled: true },
      [hub]: { endpoint: 'retired' },
    }),
  }).expect(400);
  await api('apply', {
    ...desired,
    manifest: manifest({ [feedback]: { enabled: 'true' } }),
  }).expect(400);
  await api('apply', {
    ...desired,
    manifest: { ...desired.manifest, sectionVersions: { [feedback]: 2 } },
  }).expect(400);
  await api(
    'plan',
    desired,
    mockCredentials.user.header('user:default/reader'),
  ).expect(403);
  await api('apply', desired, mockCredentials.service.header()).expect(403);
  expect((await api('status')).body.selectedRevision).toBe(boot.revision);
  await api(
    'plan',
    { ...desired, manifest: manifest({ [hub]: { endpoint: 'team-hub' } }) },
    ci,
  ).expect(403);
  await api('inspect', { sections: [hub] }, ci).expect(403);
  const results = await Promise.all([
    api('apply', desired, ci),
    api('apply', desired),
  ]);
  expect(results.map(result => result.status).sort()).toEqual([200, 409]);
});

it('adds the first delegated revision over a file-configured deployment without persisting its credentials', async () => {
  const target = await instance('baseline', {
    fileBaseline: true,
    lockFeedback: true,
    approved: false,
  });
  const { api, stop } = await target.start();
  await api('apply', {
    expectedRevision: null,
    manifest: manifest({ [feedback]: { enabled: true } }),
  }).expect(400);
  const applied = await api('apply', {
    expectedRevision: null,
    manifest: manifest({
      [pah]: { enabled: true, repositories: [{ name: 'certified' }] },
    }),
  }).expect(200);
  await target.database(async db => {
    expect(
      (await readRevision(db, applied.body.revision, key)).document,
    ).not.toHaveProperty('aap');
  });
  await stop();
  const { boot } = await target.start();
  expect(boot.revision).toBe(applied.body.revision);
  expect(boot.config.getString('ansible.rhaap.token')).toBe(aap.token);
});

it('recovers offline from a failed revision and audits recovery while preserving revision history', async () => {
  const target = await instance('recover');
  const active = await target.start();
  const working = active.boot.revision!;
  await active.stop();
  const bad = await target.database(db =>
    db.transaction(transaction =>
      saveAdminRevision(
        transaction,
        working,
        'development',
        {
          version: 2,
          aap: { baseUrl: 'https://broken.example.test' },
        } satisfies SettingsRevision,
        key,
      ),
    ),
  );
  await expect(target.start()).rejects.toThrow(
    'complete sign-in configuration',
  );
  const result = await run(
    process.execPath,
    [recover, '--config', target.configPath],
    {
      env: { ...process.env, PORTAL_SETTINGS_RECOVERY: 'last-good' },
    },
  );
  expect(result.stdout + result.stderr).toContain('recovery selection saved');
  await target.database(async db => {
    expect((await readSelection(db)).selected_revision).toBe(working);
    expect((await readRevision(db, bad, key)).document.aap).toEqual({
      baseUrl: 'https://broken.example.test',
    });
    const audit = await db('portal_config_audit')
      .where({ action: 'recover.last-good' })
      .first();
    expect(audit).toMatchObject({
      previous_revision: bad,
      selected_revision: working,
    });
    expect(JSON.stringify(audit)).not.toContain(aap.clientSecret);
  });
  expect((await target.start()).boot.revision).toBe(working);
});

it('reports the sign-in requirement without exposing an OAuth secret in the plan', async () => {
  const target = await instance('oauth');
  const { api, boot } = await target.start();
  const secret = 'new-fixture-client-secret';
  const payload = {
    expectedRevision: boot.revision,
    manifest: manifest({ [feedback]: { enabled: true } }),
    secrets: { 'ansible.aap-connection': { clientSecret: secret } },
  };
  const planned = await api('plan', payload).expect(200);
  expect(planned.body).toMatchObject({
    mode: 'manual-restart',
    requiresSignIn: true,
  });
  expect(planned.body.changes).toContainEqual({
    section: 'ansible.aap-connection',
    fields: { clientSecret: { credential: true } },
  });
  expect(planned.text).not.toContain(secret);
  await api('apply', payload).expect(200);
  expect((await api('export')).text).not.toContain(secret);
  await target.database(async db => {
    expect(
      JSON.stringify(await db('portal_config_audit').select()),
    ).not.toContain(secret);
  });
});

it('requires an unused enrollment credential before resetting a failed first setup', async () => {
  const target = await instance('reset');
  const initial = await target.database(readSelection);
  const enrollmentPath = join(scratch, 'reset-enrollment.json');
  const config = parse(await readFile(target.configPath, 'utf8'));
  config.backend.listen = { host: '127.0.0.1' };
  config.ansible.portal.onboarding = {
    enabled: true,
    freshInstall: true,
    credentialFile: enrollmentPath,
  };
  await writeFile(target.configPath, stringify(config), { mode: 0o600 });
  const spent = {
    token: randomBytes(32).toString('base64url'),
    expiresAt: Date.now() + 600000,
  };
  await target.database(async db => {
    const sessions = await createSetupSessions(db, spent);
    expect(await sessions.claim(spent.token)).toBeDefined();
  });
  const credentialFile = (token: string) =>
    writeFile(
      enrollmentPath,
      JSON.stringify({
        token,
        expiresAt: new Date(spent.expiresAt).toISOString(),
      }),
      { mode: 0o600 },
    );
  const reset = () =>
    run(process.execPath, [recover, '--config', target.configPath], {
      env: { ...process.env, PORTAL_SETTINGS_RECOVERY: 'reopen-setup' },
    });
  await credentialFile(spent.token);
  await expect(reset()).rejects.toMatchObject({
    stderr: expect.stringContaining('unexpired enrollment token'),
  });
  await credentialFile(randomBytes(32).toString('base64url'));
  await reset();
  await target.database(async db => {
    expect(await readSelection(db)).toMatchObject({
      mode: 'setup',
      selected_revision: null,
    });
    expect(
      (await readRevision(db, initial.selected_revision!, key)).document.aap,
    ).toBeDefined();
    expect(
      await db('portal_config_audit')
        .where({ action: 'recover.reopen-setup' })
        .first(),
    ).toMatchObject({ previous_revision: initial.selected_revision });
  });
});

it('requires explicit confirmation and queues one supervised restart for a cross-owner batch', async () => {
  const target = await instance('supervised');
  const { api, boot } = await target.start(true);
  const payload = {
    expectedRevision: boot.revision,
    manifest: manifest({
      'ansible.aap-connection': { clientId: 'updated-fixture-client' },
      [pah]: { enabled: true, repositories: [{ name: 'certified' }] },
    }),
  };
  const plan = await api('plan', payload).expect(200);
  expect(plan.body).toMatchObject({
    mode: 'automatic-restart',
    requiresSignIn: true,
  });
  await api('apply', payload).expect(409);
  expect((await api('status')).body.selectedRevision).toBe(boot.revision);
  const saved = await api('apply', {
    ...payload,
    restartConfirmed: true,
  }).expect(200);
  expect(saved.body).toMatchObject({
    restart: { state: 'queued', revision: saved.body.revision },
    requiresSignIn: true,
  });
  await api('apply', { ...payload, restartConfirmed: true }).expect(409);
  await target.database(async db => {
    const rows = await db('portal_config_audit').where({
      action: 'configuration.apply',
    });
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].sections)).toEqual([
      'ansible.aap-connection',
      pah,
    ]);
  });
});
