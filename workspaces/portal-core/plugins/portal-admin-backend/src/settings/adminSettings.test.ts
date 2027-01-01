/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aapConnectionSettings } from '@ansible/aap-common';
import {
  aapSettingsOwner,
  aapSetupProfile,
} from '@ansible/aap-node/setupSettings';
import { contentManagementSettingsOwner } from '@ansible/backstage-plugin-catalog-backend-module-content/setupSettings';
import { pahRepositorySettings } from '@ansible/automation-content-common';
import { readAapApiEntityConfigs } from '@ansible/backstage-plugin-catalog-backend-module-aap';
import { readPahProviderConfigs } from '@ansible/backstage-plugin-catalog-backend-module-content';
import {
  CATALOG_PROVIDERS_CONTENT,
  runWithCatalogProvidersConfigRoot,
} from '@ansible/backstage-plugin-catalog-backend-module-content/catalogConfiguration';
import { portalSettingsReadPermission } from '@ansible/portal-extension-common';
import { createServiceFactory } from '@backstage/backend-plugin-api';
import {
  mockCredentials,
  mockServices,
  startTestBackend,
} from '@backstage/backend-test-utils';
import { ConfigReader } from '@backstage/config';
import { StaticConfigSource } from '@backstage/config-loader';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import request from 'supertest';
import {
  loadPortalBoot as loadBoot,
  portalBootRef,
  verifyPortalSettings,
  withSettingsDatabase,
} from './bootstrap';
import {
  migrateSettings,
  saveSetupRevision,
  readLocalRestart,
  readRevision,
  readSelection,
  rememberVerifiedSignIn,
  restoreVerifiedSignIn,
  saveAdminRevision,
  transitionLocalRestart,
  verifyRevision,
} from './store';

const registration = {
  profile: aapSetupProfile,
  owners: [aapSettingsOwner, contentManagementSettingsOwner],
};
const loadPortalBoot: typeof loadBoot = (source, logger) =>
  loadBoot(source, logger, registration);

const initial = {
  baseUrl: 'https://aap.example.test',
  token: 'initial-service-credential',
  clientId: 'initial-oauth-client',
  clientSecret: 'initial-oauth-credential',
};

it('applies both contributors across restarts and filters PAH when disabled', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'portal-admin-settings-'));
  const databasePath = join(directory, 'portal-admin.sqlite');
  await writeFile(databasePath, '', { mode: 0o600 });
  const key = randomBytes(32);
  const oldKey = process.env.BACKEND_SECRET;
  const oldSupervised = process.env.PORTAL_SUPERVISED_RESTART;
  process.env.BACKEND_SECRET = key.toString('base64');
  const configuration = (fileOwned = false, supervised = false) => ({
    app: { baseUrl: 'http://127.0.0.1:3000' },
    permission: { enabled: true },
    ansible: {
      portal: {
        settings: { enabled: true },
        onboarding: { localDev: supervised },
      },
      ...(fileOwned && { rhaap: { baseUrl: 'https://operator.example.test' } }),
    },
    backend: {
      baseUrl: 'http://127.0.0.1:7007',
      ...(supervised && { listen: { host: '127.0.0.1' } }),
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
    catalog: {
      providers: {
        rhaap: {
          development: {
            sync: {
              orgsUsersTeams: {
                schedule: {
                  frequency: { minutes: 60 },
                  timeout: { minutes: 15 },
                },
              },
            },
          },
        },
        content: {
          development: {
            ...(fileOwned && {
              sync: {
                pahCollections: {
                  repositories: [{ name: 'operator-repository' }],
                },
              },
            }),
          },
        },
      },
    },
  });
  const logger = mockServices.logger.mock();
  const permissions = mockServices.permissions.mock();
  let editable = true;
  permissions.authorize.mockImplementation(async queries =>
    queries.map(query => ({
      result:
        editable || query.permission.name === portalSettingsReadPermission.name
          ? AuthorizeResult.ALLOW
          : AuthorizeResult.DENY,
    })),
  );
  const start = async (
    includeContent: boolean,
    fileOwned = false,
    supervised = false,
  ) => {
    const boot = await loadBoot(
      StaticConfigSource.create({
        context: 'operator.yaml',
        data: configuration(fileOwned, supervised),
      }),
      logger,
      includeContent
        ? registration
        : { ...registration, owners: [aapSettingsOwner] },
    );
    const backend = await startTestBackend({
      features: [
        createServiceFactory({
          service: portalBootRef,
          deps: {},
          factory: () => boot,
        }),
        verifyPortalSettings,
        mockServices.rootConfig.factory({ data: boot.config.get() }),
        mockServices.httpAuth.factory({
          defaultCredentials: mockCredentials.none(),
        }),
        permissions.factory,
      ],
    });
    const api = request(backend.server);
    const execute = (id: string, body: object = {}) =>
      api
        .post(`/api/portal-admin/settings/${id}`)
        .set('Authorization', mockCredentials.user.header())
        .send(body);
    return { boot, backend, execute, api };
  };

  try {
    await withSettingsDatabase(
      new ConfigReader(configuration()),
      logger,
      async db => {
        await migrateSettings(db);
        await db.transaction(trx =>
          saveSetupRevision(
            trx,
            'development',
            { version: 2, aap: initial },
            key,
          ),
        );
      },
    );
    let savedRevision: string;
    const current = await start(true);
    try {
      await current.api
        .post(
          `/api/portal-admin/settings/${aapConnectionSettings.getOperationId}`,
        )
        .expect(401);
      const read = await current
        .execute(aapConnectionSettings.getOperationId)
        .expect(200);
      expect(read.body.fields.token.secretPresent).toBe(true);
      expect(read.body.supportsApplyPreview).toBe(true);
      expect(read.text).not.toContain(initial.token);
      expect(read.text).not.toContain(initial.clientSecret);
      editable = false;
      await current
        .execute(aapConnectionSettings.saveOperationId, {
          expectedRevision: read.body.revision,
          patch: { clientId: 'denied' },
        })
        .expect(403);
      const previewId = `${aapConnectionSettings.saveOperationId}/preview`;
      const change = {
        expectedRevision: read.body.revision,
        patch: { clientId: 'changed-oauth-client', token: '' },
      };
      await current.execute(previewId, change).expect(403);
      editable = true;
      await current
        .execute(previewId, change)
        .expect(200, { mode: 'manual-restart' });
      const incompleteGatewayChange = {
        expectedRevision: read.body.revision,
        patch: { baseUrl: 'https://changed.example.test' },
      };
      await current.execute(previewId, incompleteGatewayChange).expect(400);
      await current
        .execute(aapConnectionSettings.saveOperationId, incompleteGatewayChange)
        .expect(400);
      await current
        .execute(previewId, {
          ...change,
          patch: { baseUrl: initial.baseUrl },
        })
        .expect(200, { mode: 'none' });
      await current
        .execute(previewId, { ...change, expectedRevision: 'stale' })
        .expect(409);
      await current
        .execute(aapConnectionSettings.saveOperationId, {
          ...change,
          restartConfirmed: true,
        })
        .expect(409);
      await current
        .execute(aapConnectionSettings.getOperationId)
        .expect(200, read.body);
      const aap = await current
        .execute(aapConnectionSettings.saveOperationId, change)
        .expect(200);
      await current
        .execute(pahRepositorySettings.saveOperationId, {
          expectedRevision: read.body.revision,
          patch: { name: 'validated', frequency: 60, timeout: 10 },
        })
        .expect(409);
      const pah = await current
        .execute(pahRepositorySettings.saveOperationId, {
          expectedRevision: aap.body.revision,
          patch: { name: 'validated', frequency: 60, timeout: 10 },
        })
        .expect(200);
      const nextPah = await current
        .execute(pahRepositorySettings.saveOperationId, {
          expectedRevision: pah.body.revision,
          patch: { name: 'published', frequency: 30, timeout: 5 },
        })
        .expect(200);
      savedRevision = nextPah.body.revision;
      expect(nextPah.body.pendingRestart).toBe(true);
    } finally {
      await current.backend.stop();
    }

    const restarted = await start(true);
    try {
      const [aap] = readAapApiEntityConfigs(
        restarted.boot.config,
        'orgsUsersTeams',
      );
      expect(aap.baseUrl).toBe(initial.baseUrl);
      expect(aap.token).toBe(initial.token);
      expect(
        restarted.boot.config.getString(
          'auth.providers.rhaap.development.clientId',
        ),
      ).toBe('changed-oauth-client');
      const [pah] = runWithCatalogProvidersConfigRoot(
        CATALOG_PROVIDERS_CONTENT,
        () => readPahProviderConfigs(restarted.boot.config),
      );
      expect(
        pah.pahRepositories.map(repository => [
          repository.name,
          repository.schedule?.frequency,
        ]),
      ).toEqual([
        ['validated', { minutes: 60 }],
        ['published', { minutes: 30 }],
      ]);
      const read = await restarted
        .execute(pahRepositorySettings.getOperationId)
        .expect(200);
      expect(read.body).toMatchObject({
        revision: savedRevision,
        pendingRestart: false,
      });
    } finally {
      await restarted.backend.stop();
    }

    const disabled = await start(false);
    try {
      await disabled.execute(aapConnectionSettings.getOperationId).expect(200);
      await disabled.execute(pahRepositorySettings.getOperationId).expect(404);
      await disabled
        .execute(pahRepositorySettings.saveOperationId, {
          expectedRevision: savedRevision,
          patch: { name: 'blocked', frequency: 10, timeout: 5 },
        })
        .expect(404);
      expect(
        runWithCatalogProvidersConfigRoot(CATALOG_PROVIDERS_CONTENT, () =>
          readPahProviderConfigs(disabled.boot.config),
        ),
      ).toEqual([]);
    } finally {
      await disabled.backend.stop();
    }

    const restored = await start(true, true);
    try {
      const read = await restored
        .execute(pahRepositorySettings.getOperationId)
        .expect(200);
      expect(read.body.fields.repositories).toMatchObject({
        source: 'file',
        locked: true,
      });
      await restored
        .execute(pahRepositorySettings.saveOperationId, {
          expectedRevision: savedRevision,
          patch: { name: 'blocked', frequency: 10, timeout: 5 },
        })
        .expect(400);
      await restored
        .execute(aapConnectionSettings.saveOperationId, {
          expectedRevision: savedRevision,
          patch: { baseUrl: 'https://blocked.example.test' },
        })
        .expect(400);
      const state = await withSettingsDatabase(
        restored.boot.config,
        logger,
        readSelection,
      );
      expect(state.selected_revision).toBe(savedRevision);
    } finally {
      await restored.backend.stop();
    }

    const reopened = await loadPortalBoot(
      StaticConfigSource.create({
        context: 'operator.yaml',
        data: configuration(),
      }),
      logger,
    );
    expect(
      runWithCatalogProvidersConfigRoot(CATALOG_PROVIDERS_CONTENT, () =>
        readPahProviderConfigs(reopened.config),
      )[0].pahRepositories.map(repository => repository.name),
    ).toEqual(['validated', 'published']);

    process.env.PORTAL_SUPERVISED_RESTART = '1';
    const supervised = await start(true, false, true);
    let candidate: string;
    try {
      const edit = {
        expectedRevision: savedRevision,
        patch: { clientId: 'updated-client' },
      };
      const operation = aapConnectionSettings.saveOperationId;
      await supervised
        .execute(`${operation}/preview`, {
          expectedRevision: savedRevision,
          patch: { baseUrl: 'https://new-gateway.example.test' },
        })
        .expect(400, {
          message:
            'Enter the service token and OAuth client secret for the new AAP gateway.',
        });
      await supervised.execute(`${operation}/preview`, edit).expect(200, {
        mode: 'automatic-restart',
        requiresSignIn: true,
      });
      await supervised.execute(operation, edit).expect(409);
      const accepted = await supervised
        .execute(operation, { ...edit, restartConfirmed: true })
        .expect(200);
      candidate = accepted.body.revision;
      expect(accepted.body.restart).toEqual({
        revision: candidate,
        state: 'queued',
      });
      await supervised
        .execute(operation, { ...edit, restartConfirmed: true })
        .expect(409);
      await supervised
        .execute(pahRepositorySettings.saveOperationId, {
          expectedRevision: candidate,
          patch: { name: 'blocked', frequency: 10, timeout: 5 },
        })
        .expect(409);
      await supervised.api.get('/api/portal-admin/setup/status').expect(200, {
        state: 'running',
        revision: savedRevision,
        restart: { revision: candidate, state: 'queued' },
      });
    } finally {
      await supervised.backend.stop();
    }

    await withSettingsDatabase(supervised.boot.config, logger, async db => {
      const queued = (await readLocalRestart(db))!;
      expect(queued.previousRevision).toBe(savedRevision);
      await rememberVerifiedSignIn(db, savedRevision);
      const starting = await transitionLocalRestart(db, queued, 'starting');
      await expect(
        transitionLocalRestart(db, queued, 'starting'),
      ).rejects.toThrow('selection changed');
      await expect(
        transitionLocalRestart(db, starting, 'applied'),
      ).rejects.toThrow('selection changed');
      // The backend can succeed before the app fails its readiness check.
      await verifyRevision(db, candidate);
      const restoring = await transitionLocalRestart(db, starting, 'restoring');
      expect((await readSelection(db)).selected_revision).toBe(savedRevision);
      await expect(
        transitionLocalRestart(db, restoring, 'rolled-back'),
      ).rejects.toThrow('selection changed');
      await verifyRevision(db, savedRevision);
      await transitionLocalRestart(db, restoring, 'rolled-back');
      const { document } = await readRevision(db, candidate, key);
      const next = await db.transaction(transaction =>
        saveAdminRevision(
          transaction,
          savedRevision,
          'development',
          document,
          key,
          true,
        ),
      );
      const pending = (await readLocalRestart(db))!;
      const applying = await transitionLocalRestart(db, pending, 'starting');
      await verifyRevision(db, next);
      await transitionLocalRestart(db, applying, 'applied');
      await expect(restoreVerifiedSignIn(db)).resolves.toBe(savedRevision);
      expect(await readLocalRestart(db)).toBeUndefined();
      expect(document.aap).toMatchObject({ clientId: 'updated-client' });
    });
  } finally {
    if (oldKey === undefined) delete process.env.BACKEND_SECRET;
    else process.env.BACKEND_SECRET = oldKey;
    if (oldSupervised === undefined)
      delete process.env.PORTAL_SUPERVISED_RESTART;
    else process.env.PORTAL_SUPERVISED_RESTART = oldSupervised;
    await rm(directory, { recursive: true, force: true });
  }
});
