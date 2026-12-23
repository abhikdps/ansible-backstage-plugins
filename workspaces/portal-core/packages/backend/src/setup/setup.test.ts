/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigReader } from '@backstage/config';
import { mockServices, startTestBackend } from '@backstage/backend-test-utils';
import request from 'supertest';
import portalFeatures from '../portalFeatures';
import { readLocalSetup, SETUP_PATH } from './config';

const origin = 'http://127.0.0.1:7007';
const headers = { Origin: origin, Accept: 'application/json' };
const candidate = {
  baseUrl: 'https://controller.example.test',
  token: 'fixture-token',
  clientId: 'fixture-id',
  clientSecret: 'fixture-secret',
};

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'portal-setup-test-'));
  const credentialFile = join(directory, 'enrollment.json');
  const token = randomBytes(32).toString('base64url');
  const config = {
    ansible: {
      portal: {
        onboarding: { enabled: true, freshInstall: true, credentialFile },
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
  ).rejects.toThrow(/existing AAP configuration/);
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
        portalFeatures,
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
      .expect('Cache-Control', 'no-store');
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
        portalFeatures,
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
