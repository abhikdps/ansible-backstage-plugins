/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigReader } from '@backstage/config';
import {
  EnvConfigSource,
  ConfigSources,
  StaticConfigSource,
} from '@backstage/config-loader';
import { mockServices, startTestBackend } from '@backstage/backend-test-utils';
import {
  coreServices,
  createBackendPlugin,
  createServiceFactory,
} from '@backstage/backend-plugin-api';
import { generateTlsTestFixtures } from '@ansible/automation-content-common/testing-tls';
import { readAapApiEntityConfigs } from '@ansible/backstage-plugin-catalog-backend-module-aap';
import {
  CATALOG_PROVIDERS_AAP,
  runWithCatalogProvidersConfigRoot as runWithAapRoot,
} from '@ansible/backstage-plugin-catalog-backend-module-aap/catalogConfiguration';
import { readPahProviderConfigs } from '@ansible/backstage-plugin-catalog-backend-module-content';
import {
  CATALOG_PROVIDERS_CONTENT,
  runWithCatalogProvidersConfigRoot,
} from '@ansible/backstage-plugin-catalog-backend-module-content/catalogConfiguration';
import request from 'supertest';
import { createPortalAdminPlugin } from '../index';
import {
  aapSettingsOwner,
  aapSetupProfile,
} from '@ansible/aap-node/setupSettings';
import { contentManagementSettingsOwner } from '@ansible/backstage-plugin-catalog-backend-module-content/setupSettings';
import { readLocalSetup as readSetup, SETUP_PATH } from './config';
import { setupForms } from './contributions';
import {
  loadPortalBoot as loadBoot,
  portalBootRef,
  verifyPortalSettings,
  withSettingsDatabase,
} from '../settings/bootstrap';
import { encryptSettings } from '../settings/crypto';
import { settingsOwners } from '../settings/owners';
import {
  migrateSettings,
  readRevision,
  readSelection,
  recoverSettings,
  verifyRevision,
} from '../settings/store';

const registration = {
  profile: aapSetupProfile,
  owners: [aapSettingsOwner, contentManagementSettingsOwner],
};
const portalAdmin = createPortalAdminPlugin(registration);
const readLocalSetup: typeof readSetup = config =>
  readSetup(config, aapSetupProfile);
const loadPortalBoot: typeof loadBoot = (source, logger) =>
  loadBoot(source, logger, registration);

const origin = 'http://127.0.0.1:7007';
const headers = { Origin: origin, Accept: 'application/json' };
const candidate = {
  baseUrl: 'https://controller.example.test',
  token: 'fixture-token',
  clientId: 'fixture-id',
  clientSecret: 'fixture-secret',
};

it('loads an original unversioned saved revision without rewriting its ciphertext', async () => {
  const { config, directory } = await fixture(true);
  const logger = mockServices.logger.mock();
  const previousKey = process.env.BACKEND_SECRET;
  const key = randomBytes(32);
  process.env.BACKEND_SECRET = key.toString('base64');
  const id = 'existing-unversioned-revision';
  const ciphertext = encryptSettings(key, id, JSON.stringify(candidate));
  const operator = new ConfigReader(config);
  try {
    await withSettingsDatabase(operator, logger, async db => {
      await migrateSettings(db);
      await db('portal_config_revisions').insert({
        id,
        environment: 'development',
        created_at: Date.now(),
        encrypted_config: ciphertext,
      });
      await db('portal_config_selection').where({ id: 1 }).update({
        mode: 'revision',
        selected_revision: id,
        verified_revision: id,
      });
    });
    const boot = await loadPortalBoot(
      StaticConfigSource.create({ context: 'operator.yaml', data: config }),
      logger,
    );
    expect(boot.revision).toBe(id);
    expect(boot.config.getString('ansible.rhaap.baseUrl')).toBe(
      candidate.baseUrl,
    );
    expect(
      boot.config.getString('auth.providers.rhaap.development.clientId'),
    ).toBe(candidate.clientId);
    await withSettingsDatabase(operator, logger, async db => {
      const stored = await db('portal_config_revisions').where({ id }).first();
      expect(stored.encrypted_config).toBe(ciphertext);
      const decoded = await readRevision(
        db,
        id,
        key,
        aapSetupProfile.decodeLegacy,
      );
      expect(decoded.document).toEqual({ version: 2, aap: candidate });
      expect((await readSelection(db)).verified_revision).toBe(id);
    });
  } finally {
    if (previousKey === undefined) delete process.env.BACKEND_SECRET;
    else process.env.BACKEND_SECRET = previousKey;
    await rm(directory, { recursive: true, force: true });
  }
});

async function fixture(enableStorage = false) {
  const directory = await mkdtemp(join(tmpdir(), 'portal-setup-test-'));
  const credentialFile = join(directory, 'enrollment.json');
  const token = randomBytes(32).toString('base64url');
  const config = {
    ansible: {
      portal: {
        onboarding: { enabled: true, freshInstall: true, credentialFile },
        settings: { enabled: enableStorage },
      },
    },
    backend: {
      baseUrl: origin,
      listen: { host: '127.0.0.1' },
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
  };
  const writeToken = (expiresAt: Date) =>
    writeFile(credentialFile, JSON.stringify({ token, expiresAt }), {
      mode: 0o600,
    });
  await writeToken(new Date(Date.now() + 60_000));
  if (enableStorage)
    await writeFile(join(directory, 'portal-admin.sqlite'), '', {
      mode: 0o600,
    });
  return { config, directory, token, writeToken };
}

it('keeps complete existing configuration on the normal composition', async () => {
  const config = new ConfigReader({
    ansible: {
      portal: { onboarding: { enabled: true, freshInstall: true } },
      rhaap: { baseUrl: candidate.baseUrl, token: candidate.token },
    },
    auth: {
      environment: 'production',
      providers: {
        rhaap: {
          production: {
            host: candidate.baseUrl,
            clientId: candidate.clientId,
            clientSecret: candidate.clientSecret,
          },
        },
      },
    },
  });
  await expect(readLocalSetup(config)).resolves.toBeUndefined();
  await expect(readLocalSetup(new ConfigReader({}))).resolves.toBeUndefined();
  const backend = await startTestBackend({
    features: [
      portalAdmin,
      mockServices.rootConfig.factory({ data: config.get() }),
    ],
  });
  try {
    await request(backend.server).get(`${SETUP_PATH}/status`).expect(404);
  } finally {
    await backend.stop();
  }
});

it.each([false, true])('AAP discovery and restart (local: %s)', verifyAapSetup);

/* eslint-disable jest/no-conditional-expect -- Both profiles run through it.each and have distinct setup behavior. */
async function verifyAapSetup(localDev: boolean) {
  const { config, directory, token } = await fixture(true);
  const logger = mockServices.logger.mock();
  const originalKey = process.env.BACKEND_SECRET;
  process.env.BACKEND_SECRET = randomBytes(32).toString('base64');
  let queries = 0;
  const aap = localDev
    ? createTlsServer(generateTlsTestFixtures().untrustedServer)
    : createServer();
  aap.on('request', (req, res) => {
    queries += 1;
    expect(req.url).toBe('/api/gateway/v1/organizations/?page_size=100');
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== 'Bearer fixture-token') {
      res.statusCode = 403;
      res.end('{}');
      return;
    }
    res.end(
      JSON.stringify({
        results: [
          { id: 1, name: 'Engineering' },
          { id: 2, name: 'Platform' },
        ],
        next: null,
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    aap.once('error', reject);
    aap.listen(0, '127.0.0.1', resolve);
  });
  let fresh: Awaited<ReturnType<typeof startTestBackend>> | undefined;
  let restarted: Awaited<ReturnType<typeof startTestBackend>> | undefined;
  try {
    const address = aap.address();
    if (!address || typeof address === 'string')
      throw new Error('AAP fixture is unavailable.');
    const connection = {
      ...candidate,
      baseUrl: `${localDev ? 'https' : 'http'}://127.0.0.1:${address.port}`,
      ...(localDev && { checkSSL: false, oauthCheckSSL: true }),
    };
    const owner = {
      id: 'fixture.settings',
      owner: 'fixture',
      configKey: 'settings',
      version: 1,
      title: 'Fixture settings',
      category: 'Other',
      schema: {
        type: 'object',
        properties: { enabled: { type: 'boolean', title: 'Enabled' } },
        required: ['enabled'],
      },
    };
    const contributions = {
      'ansible.aap-identity-sync': {
        enabled: true,
        frequency: 55,
        timeout: 11,
      },
      'ansible.aap-template-sync': {
        enabled: true,
        frequency: 45,
        timeout: 10,
        labels: 'self-service, launch',
        excludeLabels: 'internal',
        surveyEnabled: 'without',
      },
      'automation-content.pah-repository': {
        enabled: true,
        frequency: 60,
        timeout: 15,
        repositories: [{ name: 'validated' }],
      },
      'automation-content.git-discovery': {
        enabled: true,
        frequency: 90,
        timeout: 15,
        sources: [
          {
            connection: 'github:git.example.test',
            name: 'automation',
            branches: 'main, release',
            galaxyFilePaths: 'collections/galaxy.yml',
            frequency: 30,
            timeout: 5,
          },
        ],
      },
      'automation-content.oci-discovery': {
        owner: 'group:default/automation',
        registries: [
          {
            registry: 'internal',
            repositories: 'ansible/ee',
            frequency: 70,
            timeout: 9,
            repositoryTags: [
              { repository: 'ansible/ee', tags: 'ansible, stable' },
            ],
          },
        ],
      },
      [owner.id]: { enabled: true },
    };
    const data = {
      ...config,
      ...(localDev && {
        integrations: {
          github: [{ host: 'git.example.test', token: 'fixture-scm-token' }],
        },
        catalog: {
          providers: {
            content: { development: {} },
            automationContent: {
              approvedRegistries: [
                {
                  name: 'internal',
                  url: 'https://registry.example.test',
                  auth: { type: 'bearer', token: 'fixture-registry-token' },
                },
              ],
            },
          },
        },
      }),
      ansible: {
        portal: {
          ...config.ansible.portal,
          settings: { enabled: true, pah: { enabled: localDev } },
          onboarding: {
            ...config.ansible.portal.onboarding,
            ...(localDev
              ? {
                  localDev,
                  allowUnverifiedAapTls: true,
                  contributions: [owner],
                }
              : { allowedAapUrls: [connection.baseUrl] }),
          },
        },
      },
    };
    fresh = await startTestBackend({
      features: [portalAdmin, mockServices.rootConfig.factory({ data })],
    });
    const api = request(fresh.server);
    const localHeaders = { ...headers, Host: new URL(origin).host };
    await api
      .get(`${SETUP_PATH}/status`)
      .set(localHeaders)
      .expect(200, { state: 'setup' });
    if (localDev) {
      await api.get(SETUP_PATH).set('Host', 'outside.example.test').expect(403);
      await api
        .get(`${SETUP_PATH}/contributions`)
        .set(localHeaders)
        .expect(401);
    }
    await api
      .post(`${SETUP_PATH}/discover`)
      .set(localHeaders)
      .send(connection)
      .expect(401);
    const claim = await api
      .post(`${SETUP_PATH}/claim`)
      .set(localHeaders)
      .send({ token })
      .expect(200);
    const cookie = claim.headers['set-cookie'][0].split(';')[0];
    const page = await api
      .get(SETUP_PATH)
      .set('Host', localHeaders.Host)
      .set('Cookie', cookie)
      .expect(200)
      .expect('Content-Type', /html/);
    if (localDev) {
      expect(page.text).toContain('id="portal-setup"');
      const nonce = page.text.match(
        /property="csp-nonce" nonce="([^"]+)"/,
      )?.[1];
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(page.headers['content-security-policy']).toContain(
        `style-src 'self' 'nonce-${nonce}'`,
      );
      expect(page.headers['content-security-policy']).toContain(
        "script-src 'self'",
      );
      expect(page.headers['content-security-policy']).not.toContain(
        'unsafe-inline',
      );
      const catalog = await api
        .get(`${SETUP_PATH}/contributions`)
        .set(localHeaders)
        .set('Cookie', cookie)
        .expect(200);
      expect(
        catalog.body.sections.map((section: { id: string }) => section.id),
      ).toEqual([
        'ansible.aap-connection',
        'ansible.aap-organization-scope',
        'ansible.aap-identity-sync',
        'ansible.aap-template-sync',
        'automation-content.pah-repository',
        'automation-content.git-discovery',
        'automation-content.oci-discovery',
        owner.id,
      ]);
      expect(catalog.text).not.toMatch(
        /fixture-(scm|registry)-token|registry\.example\.test/,
      );
      expect(catalog.body.sections[0].values).toEqual({
        checkSSL: true,
        oauthCheckSSL: true,
      });
      expect(catalog.body.sections[0].locked).toEqual({});
      await api
        .post(`${SETUP_PATH}/review`)
        .set(localHeaders)
        .set('Cookie', cookie)
        .send({ contributions: { [owner.id]: { path: 'backend.baseUrl' } } })
        .expect(400);
      await api
        .post(`${SETUP_PATH}/review`)
        .set(localHeaders)
        .set('Cookie', cookie)
        .send({ contributions: { 'unregistered.settings': { enabled: true } } })
        .expect(400);
      await api
        .post(`${SETUP_PATH}/review`)
        .set(localHeaders)
        .set('Cookie', cookie)
        .send({
          contributions: {
            'automation-content.git-discovery': {
              sources: [
                { connection: 'github:other.example.test', name: 'automation' },
              ],
            },
          },
        })
        .expect(400);
      await api
        .post(`${SETUP_PATH}/review`)
        .set(localHeaders)
        .set('Cookie', cookie)
        .send({
          contributions: {
            'automation-content.oci-discovery': {
              registries: [
                {
                  registry: 'internal',
                  url: 'https://other.example.test',
                  repositories: 'ansible/ee',
                },
              ],
            },
          },
        })
        .expect(400);
      await api
        .post(`${SETUP_PATH}/review`)
        .set(localHeaders)
        .set('Cookie', cookie)
        .send({ contributions })
        .expect(200, { valid: true });
    } else {
      expect(page.text).toMatch(/Save settings for restart/);
    }
    const discover = (value: typeof connection) =>
      api
        .post(`${SETUP_PATH}/discover`)
        .set(localHeaders)
        .set('Cookie', cookie)
        .send(value);
    if (localDev) {
      await discover({
        ...candidate,
        baseUrl: 'http://aap.example.test',
      }).expect(400);
    } else {
      await discover(candidate).expect(422);
    }
    expect(queries).toBe(0);
    if (localDev) {
      // The OAuth choice does not disable verification for the service API.
      await discover({
        ...connection,
        checkSSL: true,
        oauthCheckSSL: false,
      }).expect(422);
      expect(queries).toBe(0);
    }
    await discover({ ...connection, token: 'invalid' }).expect(422);
    const discovered = await discover(connection).expect(200);
    expect(discovered.body.organizations).toEqual([
      { id: 1, name: 'Engineering' },
      { id: 2, name: 'Platform' },
    ]);
    const apply = (organizations: number[], baseUrl = connection.baseUrl) =>
      api
        .post(`${SETUP_PATH}/apply`)
        .set(localHeaders)
        .set('Cookie', cookie)
        .send({
          ...connection,
          baseUrl,
          organizations,
          expectedRevision: null,
          ...(localDev && { contributions }),
        });
    const before = queries;
    await apply([1], `${connection.baseUrl}/different-gateway`).expect(422);
    expect(queries).toBe(before);
    await apply([1, 99]).expect(400);
    const saved = await apply([1, 2]).expect(201);
    const revision = saved.body.revision;
    await apply([1]).expect(401);
    await api
      .get(`${SETUP_PATH}/status`)
      .set(localHeaders)
      .expect(200, {
        state: 'pending-restart',
        ...(localDev && { revision }),
      });
    await fresh.stop();
    fresh = undefined;

    const boot = await loadPortalBoot(
      StaticConfigSource.create({ context: 'operator.yaml', data }),
      logger,
    );
    expect(boot.config.getString('auth.providers.rhaap.development.host')).toBe(
      connection.baseUrl,
    );
    expect(
      boot.config.getStringArray('catalog.providers.aap.development.orgs'),
    ).toEqual(['engineering', 'platform']);
    expect(
      boot.config.getBoolean(
        'catalog.providers.aap.development.multiOrgEnabled',
      ),
    ).toBe(true);
    expect(boot.projection?.data).not.toHaveProperty('backend');
    if (localDev) {
      expect(boot.config.getBoolean('ansible.rhaap.checkSSL')).toBe(false);
      expect(
        boot.config.getBoolean('auth.providers.rhaap.development.checkSSL'),
      ).toBe(true);
      const [pah] = runWithCatalogProvidersConfigRoot(
        CATALOG_PROVIDERS_CONTENT,
        () => readPahProviderConfigs(boot.config),
      );
      expect(pah.pahRepositories).toEqual([
        expect.objectContaining({
          name: 'validated',
          schedule: expect.objectContaining({
            frequency: { minutes: 60 },
            timeout: { minutes: 15 },
          }),
        }),
      ]);
      const [identitySync, templateSync] = runWithAapRoot(
        CATALOG_PROVIDERS_AAP,
        () => [
          readAapApiEntityConfigs(boot.config, 'orgsUsersTeams'),
          readAapApiEntityConfigs(boot.config, 'jobTemplates'),
        ],
      );
      expect(identitySync).toEqual([
        expect.objectContaining({
          organizations: ['engineering', 'platform'],
          schedule: expect.objectContaining({
            frequency: { minutes: 55 },
            timeout: { minutes: 11 },
          }),
        }),
      ]);
      expect(templateSync).toEqual([
        expect.objectContaining({
          jobTemplateLabels: ['self-service', 'launch'],
          jobTemplateExcludeLabels: ['internal'],
          surveyEnabled: false,
          schedule: expect.objectContaining({
            frequency: { minutes: 45 },
            timeout: { minutes: 10 },
          }),
        }),
      ]);
      const git = boot.config.getConfig(
        'catalog.providers.content.development.sync.ansibleGitContents',
      );
      expect(git.getConfigArray('providers.github')[0].get()).toEqual({
        host: 'git.example.test',
        name: 'git.example.test',
        orgs: [
          {
            name: 'automation',
            branches: ['main', 'release'],
            galaxyFilePaths: ['collections/galaxy.yml'],
            schedule: { frequency: { minutes: 30 }, timeout: { minutes: 5 } },
          },
        ],
      });
      expect(git.get('schedule')).toEqual({
        frequency: { minutes: 90 },
        timeout: { minutes: 15 },
      });
      expect(
        boot.config
          .getConfigArray('catalog.providers.automationContent.registries')[0]
          .get(),
      ).toEqual({
        name: 'internal',
        url: 'https://registry.example.test',
        auth: { type: 'bearer', token: 'fixture-registry-token' },
        repositories: ['ansible/ee'],
        schedule: {
          frequency: { minutes: 70 },
          timeout: { minutes: 9 },
          initialDelay: { seconds: 45 },
        },
        repositoryTags: [
          { repository: 'ansible/ee', tags: ['ansible', 'stable'] },
        ],
      });
    }
    const observed = jest.fn();
    const fixturePlugin = createBackendPlugin({
      pluginId: 'setup-fixture',
      register(env) {
        env.registerInit({
          deps: { rootConfig: coreServices.rootConfig },
          async init({ rootConfig }) {
            observed(
              rootConfig.getBoolean(
                'ansible.pluginSettings.fixture.settings.enabled',
              ),
            );
          },
        });
      },
    });
    restarted = await startTestBackend({
      features: [
        createServiceFactory({
          service: portalBootRef,
          deps: {},
          factory: () => boot,
        }),
        verifyPortalSettings,
        ...(localDev ? [fixturePlugin] : []),
        mockServices.rootConfig.factory({ data: boot.config.get() }),
      ],
    });
    await request(restarted.server)
      .get(`${SETUP_PATH}/status`)
      .expect(200, { state: 'running', revision });
    if (localDev) expect(observed).toHaveBeenCalledWith(true);
  } finally {
    await restarted?.stop();
    await fresh?.stop();
    await new Promise<void>(resolve => aap.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
    if (originalKey === undefined) delete process.env.BACKEND_SECRET;
    else process.env.BACKEND_SECRET = originalKey;
  }
}
/* eslint-enable jest/no-conditional-expect */

it('enforces operator locks on setup TLS and PAH values and ignores disabled owners', () => {
  const forms = setupForms(
    new ConfigReader({
      ansible: {
        rhaap: { checkSSL: true },
        portal: {
          settings: { pah: { enabled: true } },
          onboarding: {
            allowUnverifiedAapTls: true,
            contributions: [{ enabled: false }],
          },
        },
      },
      auth: { providers: { rhaap: { development: { checkSSL: false } } } },
      catalog: {
        providers: {
          content: {
            development: {
              sync: { pahCollections: { repositories: [], enabled: false } },
            },
          },
        },
      },
    }),
    'development',
    true,
    registration,
  );
  const aap = forms.sections.find(
    form => form.id === 'ansible.aap-connection',
  )!;
  const pah = forms.sections.find(
    form => form.id === 'automation-content.pah-repository',
  )!;
  expect(forms.sections.map(form => form.id)).not.toContain('fixture.settings');
  expect(aap.values).toEqual({ checkSSL: true, oauthCheckSSL: false });
  expect(aap.locked).toEqual({
    checkSSL: expect.any(String),
    oauthCheckSSL: expect.any(String),
  });
  expect(() =>
    forms.validateDraft({ [aap.id]: { ...candidate, checkSSL: false } }),
  ).toThrow('Check the editable fields');
  expect(() =>
    forms.validateDraft({ [aap.id]: { ...candidate, oauthCheckSSL: true } }),
  ).toThrow('Check the editable fields');
  expect(pah.locked).toEqual({
    enabled: expect.any(String),
    repositories: expect.any(String),
  });
  expect(() => forms.validateDraft({ [pah.id]: { enabled: true } })).toThrow(
    'Check the editable fields',
  );
  expect(() =>
    forms.validateDraft({
      [pah.id]: { repositories: [{ name: 'new', frequency: 60, timeout: 10 }] },
    }),
  ).toThrow('Check the editable fields');
});

it('preserves file-owned schedules and source lists when applying a prior wizard revision', () => {
  const schedule = { frequency: { cron: '0 * * * *' }, timeout: 'PT5M' };
  const data = {
    catalog: {
      providers: {
        aap: {
          development: { sync: { orgsUsersTeams: { schedule } } },
        },
        content: {
          development: {
            sync: {
              ansibleGitContents: {
                enabled: false,
                providers: { github: [], gitlab: [] },
              },
            },
          },
        },
        automationContent: { registries: [] },
        rhaap: { development: { sync: { jobTemplates: { enabled: false } } } },
      },
    },
  };
  const owners = settingsOwners(
    [{ context: 'operator.yaml', data }],
    'development',
    registration,
  );
  const forms = setupForms(
    new ConfigReader(data),
    'development',
    true,
    registration,
  );
  const identity = forms.sections.find(
    form => form.id === 'ansible.aap-identity-sync',
  )!;
  expect(identity.locked).toMatchObject({
    frequency: expect.any(String),
    timeout: expect.any(String),
  });
  expect(() =>
    forms.validateDraft({ [identity.id]: { frequency: 30 } }),
  ).toThrow('Check the editable fields');

  const effective = owners.effective({
    version: 2,
    aap: candidate,
    identity: { orgs: ['engineering'], multiOrgEnabled: false },
    setupContributions: {
      'ansible.aap-identity-sync': {
        version: 1,
        values: { enabled: true, frequency: 30, timeout: 5 },
      },
      'ansible.aap-template-sync': {
        version: 1,
        values: { enabled: true, labels: 'self-service' },
      },
      'automation-content.git-discovery': {
        version: 1,
        values: {
          enabled: true,
          sources: [{ name: 'old', connection: 'github:old.example.test' }],
        },
      },
      'automation-content.oci-discovery': {
        version: 1,
        values: {
          registries: [{ registry: 'old', repositories: 'ansible/ee' }],
        },
      },
    },
  });
  const aap = effective.getConfig('catalog.providers.aap.development');
  const content = effective.getConfig('catalog.providers.content.development');
  expect(aap.get('sync.orgsUsersTeams.schedule')).toEqual(schedule);
  expect(aap.getStringArray('sync.jobTemplates.labels')).toEqual([
    'self-service',
  ]);
  expect(
    effective.getBoolean(
      'catalog.providers.rhaap.development.sync.jobTemplates.enabled',
    ),
  ).toBe(false);
  expect(
    effective.getOptional('catalog.providers.rhaap.development.orgs'),
  ).toBeUndefined();
  expect(content.get('sync.ansibleGitContents.providers')).toEqual({
    github: [],
    gitlab: [],
  });
  expect(content.getBoolean('sync.ansibleGitContents.enabled')).toBe(false);
  expect(
    effective.getConfigArray('catalog.providers.automationContent.registries'),
  ).toHaveLength(0);
});

it('closes setup when existing AAP configuration is partial or intent is missing', async () => {
  const onboarding = { enabled: true, freshInstall: true };
  await expect(
    readLocalSetup(
      new ConfigReader({
        ansible: {
          portal: { onboarding },
          rhaap: { baseUrl: candidate.baseUrl },
        },
      }),
    ),
  ).rejects.toThrow(/existing sign-in configuration/);
  await expect(
    readLocalSetup(
      new ConfigReader({
        ansible: { portal: { onboarding: { enabled: true } } },
      }),
    ),
  ).rejects.toThrow(/fresh-install intent/);
});

it('requires a loopback listener and persistent SQLite', async () => {
  const { config, directory } = await fixture();
  try {
    await expect(
      readLocalSetup(
        new ConfigReader({
          ...config,
          backend: { ...config.backend, listen: { host: '0.0.0.0' } },
        }),
      ),
    ).rejects.toThrow(/loopback/);
    await expect(
      readLocalSetup(
        new ConfigReader({
          ...config,
          backend: {
            ...config.backend,
            database: { client: 'better-sqlite3', connection: ':memory:' },
          },
        }),
      ),
    ).rejects.toThrow(/SQLite connection directory/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('boots the restricted feature set, claims once, validates and revokes across restarts', async () => {
  const { config, directory, token } = await fixture();
  const boots: Array<Awaited<ReturnType<typeof startTestBackend>>> = [];
  const start = async () => {
    const backend = await startTestBackend({
      features: [
        portalAdmin,
        mockServices.rootConfig.factory({ data: config }),
      ],
    });
    boots.push(backend);
    return request(backend.server);
  };
  try {
    const api = await start();
    await api
      .get(SETUP_PATH)
      .set('Accept', 'text/html')
      .expect(200)
      .expect(/Claim setup/)
      .expect('Cache-Control', 'no-store')
      .expect('Referrer-Policy', 'same-origin');
    await api
      .post(`${SETUP_PATH}/validate`)
      .set(headers)
      .send(candidate)
      .expect(401);
    await api
      .post(`${SETUP_PATH}/claim`)
      .set('Accept', 'application/json')
      .send({ token })
      .expect(403);
    await api
      .post(`${SETUP_PATH}/claim`)
      .set(headers)
      .send({ token: randomBytes(32).toString('base64url') })
      .expect(403);

    const results = await Promise.all([
      api.post(`${SETUP_PATH}/claim`).set(headers).send({ token }),
      api.post(`${SETUP_PATH}/claim`).set(headers).send({ token }),
    ]);
    expect(results.map(result => result.status).sort()).toEqual([200, 403]);
    const claimed = results.find(result => result.status === 200)!;
    const setCookie = claimed.headers['set-cookie'][0];
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(setCookie).toContain(`Path=${SETUP_PATH}`);
    const cookie = setCookie.split(';')[0];
    await api
      .get(SETUP_PATH)
      .set('Cookie', cookie)
      .set('Accept', 'text/html')
      .expect(200)
      .expect(/Validate settings/);

    await api
      .post(`${SETUP_PATH}/validate`)
      .set({ ...headers, Origin: 'https://elsewhere.example' })
      .set('Cookie', cookie)
      .send(candidate)
      .expect(403);
    await api
      .post(`${SETUP_PATH}/validate`)
      .set(headers)
      .set('Cookie', cookie)
      .send({ ...candidate, baseUrl: 'ftp://controller.example.test' })
      .expect(400);
    const validated = await api
      .post(`${SETUP_PATH}/validate`)
      .set(headers)
      .set('Cookie', cookie)
      .send(candidate)
      .expect(200);
    expect(validated.text).not.toContain(candidate.token);
    expect(validated.text).not.toContain(candidate.clientSecret);

    for (const path of [
      '/api/catalog/ansible/sync/from-aap/job_templates',
      '/api/scaffolder/v2/tasks',
      '/api/permission/roles',
      '/api/compliance/settings',
      '/api/auth/guest/refresh',
      `${SETUP_PATH}/apply`,
    ]) {
      await api.post(path).set(headers).set('Cookie', cookie).expect(404);
    }

    await api
      .post(`${SETUP_PATH}/end`)
      .set(headers)
      .set('Cookie', cookie)
      .expect(200);
    await api
      .post(`${SETUP_PATH}/validate`)
      .set(headers)
      .set('Cookie', cookie)
      .send(candidate)
      .expect(401);
    await boots.pop()!.stop();
    const restarted = await start();
    await restarted
      .post(`${SETUP_PATH}/claim`)
      .set(headers)
      .send({ token })
      .expect(403);
    await restarted
      .post(`${SETUP_PATH}/validate`)
      .set(headers)
      .set('Cookie', cookie)
      .send(candidate)
      .expect(401);
  } finally {
    await Promise.all(boots.map(backend => backend.stop()));
    await rm(directory, { recursive: true, force: true });
  }
});

it('rejects an expired enrollment even with a correctly provisioned token', async () => {
  const { config, directory, token, writeToken } = await fixture();
  try {
    await writeToken(new Date(Date.now() - 60_000));
    const backend = await startTestBackend({
      features: [
        portalAdmin,
        mockServices.rootConfig.factory({ data: config }),
      ],
    });
    try {
      const response = await request(backend.server)
        .post(`${SETUP_PATH}/claim`)
        .set(headers)
        .send({ token });
      expect(response.status).toBe(403);
    } finally {
      await backend.stop();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('applies one encrypted revision, reloads it with operator precedence, and rolls back', async () => {
  const { config, directory, token } = await fixture(true);
  const key = randomBytes(32);
  const previousKey = process.env.BACKEND_SECRET;
  process.env.BACKEND_SECRET = key.toString('base64');
  const logger = mockServices.logger.mock();
  const sources = StaticConfigSource.create({
    data: config,
    context: 'setup.yaml',
  });
  const operator = StaticConfigSource.create({
    context: 'operator.yaml',
    data: {
      ansible: { rhaap: { baseUrl: candidate.baseUrl, token: 'file-token' } },
      auth: {
        providers: {
          rhaap: {
            development: {
              host: candidate.baseUrl,
              clientId: 'file-client',
              clientSecret: 'file-secret',
            },
          },
        },
      },
    },
  });
  const env = EnvConfigSource.create({
    env: {
      APP_CONFIG_auth_providers_rhaap_development_clientId: 'env-client',
    },
  });
  const operatorSources = ConfigSources.merge([sources, operator]);
  const localConfig = new ConfigReader(config);
  try {
    const backend = await startTestBackend({
      features: [
        portalAdmin,
        mockServices.rootConfig.factory({ data: config }),
      ],
    });
    let revision: string;
    try {
      const api = request(backend.server);
      await api
        .post(`${SETUP_PATH}/apply`)
        .set(headers)
        .send(candidate)
        .expect(401);
      const claim = await api
        .post(`${SETUP_PATH}/claim`)
        .set(headers)
        .send({ token })
        .expect(200);
      const cookie = claim.headers['set-cookie'][0].split(';')[0];
      const apply = (expectedRevision: string | null) =>
        api
          .post(`${SETUP_PATH}/apply`)
          .set(headers)
          .set('Cookie', cookie)
          .send({ ...candidate, expectedRevision });
      await apply('stale').expect(409);
      const competing = await Promise.all([apply(null), apply(null)]);
      expect(competing.map(response => response.status).sort()).toEqual([
        201, 401,
      ]);
      const saved = competing.find(response => response.status === 201)!;
      revision = saved.body.revision;
      expect(saved.body.pendingRestart).toBe(true);
      expect(saved.text).not.toContain(candidate.token);
      expect(saved.text).not.toContain(candidate.clientSecret);
      await api.get(SETUP_PATH).set(headers).expect(200, {
        setupRequired: true,
        claimed: false,
        pendingRestart: true,
        message: 'A revision is saved. Restart the backend to load it.',
      });
    } finally {
      await backend.stop();
    }

    await withSettingsDatabase(localConfig, logger, async db => {
      const rows = await db('portal_config_revisions').select(
        'encrypted_config',
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].encrypted_config).not.toContain(candidate.token);
      expect(rows[0].encrypted_config).not.toContain(candidate.clientSecret);
      expect((await readSelection(db)).verified_revision).toBeNull();
    });

    const loaded = await loadPortalBoot(sources, logger);
    expect(loaded.revision).toEqual(revision);
    expect(loaded.config.getString('ansible.rhaap.token')).toBe(
      candidate.token,
    );
    const overridden = await loadPortalBoot(
      ConfigSources.merge([sources, operator, env]),
      logger,
    );
    expect(overridden.config.getString('ansible.rhaap.token')).toBe(
      'file-token',
    );
    expect(
      overridden.config.getString('auth.providers.rhaap.development.clientId'),
    ).toBe('env-client');
    expect(overridden.sources).toMatchObject({
      'ansible.rhaap.token': 'file',
      'auth.providers.rhaap.development.clientId': 'environment',
    });
    expect(
      (await loadPortalBoot(sources, logger)).sources?.['ansible.rhaap.token'],
    ).toBe('database');

    // Seed a bad candidate to exercise recovery after a later revision fails.
    await withSettingsDatabase(localConfig, logger, async db => {
      await verifyRevision(db, revision);
      const failed = 'failed-fixture';
      await db('portal_config_revisions').insert({
        id: failed,
        environment: 'development',
        created_at: Date.now(),
        encrypted_config: encryptSettings(
          randomBytes(32),
          failed,
          JSON.stringify(candidate),
        ),
      });
      await db('portal_config_selection')
        .where({ id: 1 })
        .update({ selected_revision: failed });
    });
    await expect(loadPortalBoot(sources, logger)).rejects.toThrow(
      /could not be decrypted/,
    );
    await withSettingsDatabase(localConfig, logger, db =>
      recoverSettings(db, 'last-good', false),
    );
    expect((await loadPortalBoot(sources, logger)).revision).toBe(revision);
    await withSettingsDatabase(localConfig, logger, db =>
      recoverSettings(db, 'file', true),
    );
    await expect(loadPortalBoot(sources, logger)).rejects.toThrow(
      /operator-file settings baseline/,
    );
    const restored = await loadPortalBoot(operatorSources, logger);
    expect(restored.revision).toBeUndefined();
    expect(restored.config.getString('ansible.rhaap.token')).toBe('file-token');
    await withSettingsDatabase(localConfig, logger, async db => {
      expect(await db('portal_config_revisions').select('id')).toHaveLength(2);
    });
    await rename(
      join(directory, 'portal-admin.sqlite'),
      join(directory, 'backup.sqlite'),
    );
    await expect(loadPortalBoot(sources, logger)).rejects.toThrow(
      /database is missing/,
    );
  } finally {
    if (previousKey === undefined) {
      delete process.env.BACKEND_SECRET;
    } else {
      process.env.BACKEND_SECRET = previousKey;
    }
    await rm(directory, { recursive: true, force: true });
  }
});
