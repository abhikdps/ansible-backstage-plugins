/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AAPClient, ansibleServiceRef } from '@ansible/aap-node';
import {
  coreServices,
  createServiceFactory,
} from '@backstage/backend-plugin-api';
import { authServiceFactory } from '@backstage/backend-defaults/auth';
import { databaseServiceFactory } from '@backstage/backend-defaults/database';
import { httpAuthServiceFactory } from '@backstage/backend-defaults/httpAuth';
import { mockServices, startTestBackend } from '@backstage/backend-test-utils';
import authBackend from '@backstage/plugin-auth-backend';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import request from 'supertest';
import { authModuleRhaapProvider } from '../module';

const path = '/api/auth/rhaap';
const origin = 'http://localhost:3000';

function readCookies(response: { headers: Record<string, unknown> }) {
  return (response.headers['set-cookie'] ?? []) as string[];
}

describe('Portal authentication lifecycle', () => {
  let fixture: Server;
  let aapUrl: string;
  let directory: string;
  let credentialFile: string;
  let isAapSuperuser: boolean;
  let allowEdit: boolean;
  let revokeFails: boolean;
  let revoked: boolean;

  beforeAll(async () => {
    fixture = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/o/token/') {
        res.end(
          JSON.stringify({
            access_token: 'aap-access',
            refresh_token: 'aap-refresh',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'read',
          }),
        );
      } else if (
        req.url === '/api/gateway/v1/me/' &&
        req.headers.authorization === 'Bearer aap-access'
      ) {
        res.end(
          JSON.stringify({
            results: [
              {
                id: 42,
                username: 'test-admin',
                is_superuser: isAapSuperuser,
              },
            ],
          }),
        );
      } else if (req.url === '/o/revoke_token/') {
        revoked = true;
        res.statusCode = revokeFails ? 503 : 200;
        res.end('{}');
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
    await new Promise<void>(resolve =>
      fixture.listen(0, '127.0.0.1', () => resolve()),
    );
    const address = fixture.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing AAP fixture address.');
    aapUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      fixture.close(error => (error ? reject(error) : resolve())),
    );
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'portal-auth-lifecycle-'));
    credentialFile = join(directory, 'recovery.json');
    isAapSuperuser = true;
    allowEdit = true;
    revokeFails = false;
    revoked = false;
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function boot(clientSecret = 'fixture-client-secret') {
    const permissions = mockServices.permissions.mock();
    permissions.authorize.mockImplementation(async queries =>
      queries.map(query => ({
        result:
          allowEdit || query.permission.name.endsWith('.read')
            ? AuthorizeResult.ALLOW
            : AuthorizeResult.DENY,
      })),
    );
    return startTestBackend({
      features: [
        authBackend,
        authModuleRhaapProvider,
        authServiceFactory,
        httpAuthServiceFactory,
        databaseServiceFactory,
        permissions.factory,
        mockServices.rootConfig.factory({
          data: {
            app: { baseUrl: origin },
            backend: {
              baseUrl: 'http://localhost:7007',
              database: { client: 'better-sqlite3', connection: { directory } },
            },
            permission: { enabled: true },
            dangerouslyAllowSignInWithoutUserInCatalog: true,
            ansible: {
              rhaap: { baseUrl: aapUrl, token: 'fixture-service-token' },
              portal: {
                authLifecycle: {
                  enabled: true,
                  recoveryCredentialFile: credentialFile,
                },
              },
            },
            auth: {
              environment: 'development',
              providers: {
                rhaap: {
                  development: {
                    host: aapUrl,
                    clientId: 'fixture-client',
                    clientSecret,
                    signIn: {
                      resolvers: [{ resolver: 'usernameMatchingUser' }],
                    },
                  },
                },
              },
            },
          },
        }),
        createServiceFactory({
          service: ansibleServiceRef,
          deps: {
            rootConfig: coreServices.rootConfig,
            logger: coreServices.logger,
          },
          factory: dependencies => new AAPClient(dependencies),
        }),
      ],
    });
  }

  async function authorize(
    agent: ReturnType<typeof request.agent>,
    deny = false,
  ) {
    const start = await agent
      .get(`${path}/start`)
      .query({ env: 'development', origin })
      .expect(302);
    const state = new URL(start.headers.location).searchParams.get('state');
    const callback = await agent
      .get(`${path}/handler/frame`)
      .query({
        state,
        ...(deny ? { error: 'access_denied' } : { code: 'fixture-code' }),
      })
      .expect(200);
    const payload = callback.text.match(
      /authResponse = decodeURIComponent\('([^']+)'\)/,
    )?.[1];
    if (!payload) throw new Error('OAuth callback did not emit a response.');
    return {
      result: JSON.parse(decodeURIComponent(payload)),
      cookies: readCookies(callback),
    };
  }

  const handoff = (agent: ReturnType<typeof request.agent>, token: string) =>
    agent
      .post(`${path}/lifecycle/handoff`)
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`);

  async function issueRecovery(
    issuedAt = Date.now(),
    expiresAt = issuedAt + 60_000,
  ) {
    const token = randomBytes(32).toString('base64url');
    await writeFile(
      credentialFile,
      JSON.stringify({
        token,
        issuedAt: new Date(issuedAt).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
      }),
      { mode: 0o600 },
    );
    return token;
  }

  const claim = (agent: ReturnType<typeof request.agent>, credential: string) =>
    agent
      .post(`${path}/lifecycle/claim`)
      .set('Origin', origin)
      .send({ credential });

  it('requires a successful interactive AAP administrator login and settings authorization', async () => {
    const backend = await boot();
    try {
      const browser = request.agent(backend.server);
      const failed = await authorize(browser, true);
      expect(failed.result.error.message).toContain('access_denied');
      expect(
        failed.cookies.some(cookie =>
          cookie.startsWith('portal-rhaap-handoff='),
        ),
      ).toBe(false);

      isAapSuperuser = false;
      const regular = await authorize(browser);
      await handoff(
        browser,
        regular.result.response.backstageIdentity.token,
      ).expect(403);

      isAapSuperuser = true;
      const accepted = await authorize(browser);
      const token = accepted.result.response.backstageIdentity.token;
      await handoff(request.agent(backend.server), token).expect(403);
      await handoff(
        browser,
        regular.result.response.backstageIdentity.token,
      ).expect(403);
      allowEdit = false;
      await handoff(browser, token).expect(403);
      allowEdit = true;
      await handoff(browser, token).expect(204);
      await browser.get(`${path}/lifecycle`).expect(200, {
        ready: true,
        recoveryAvailable: false,
        recoveryClaimed: false,
      });
    } finally {
      await backend.stop();
    }
    const restarted = await boot();
    try {
      await request(restarted.server).get(`${path}/lifecycle`).expect(200, {
        ready: true,
        recoveryAvailable: false,
        recoveryClaimed: false,
      });
    } finally {
      await restarted.stop();
    }
  });

  it('rejects handoff proof from an earlier OAuth configuration', async () => {
    const backend = await boot();
    let callback: Awaited<ReturnType<typeof authorize>>;
    try {
      callback = await authorize(request.agent(backend.server));
    } finally {
      await backend.stop();
    }
    const restarted = await boot('rotated-fixture-secret');
    try {
      const browser = request.agent(restarted.server);
      expect((await browser.get(`${path}/lifecycle`)).body.ready).toBe(false);
      const priorProof = callback.cookies
        .find(cookie => cookie.startsWith('portal-rhaap-handoff='))!
        .split(';')[0];
      await handoff(browser, callback.result.response.backstageIdentity.token)
        .set('Cookie', priorProof)
        .expect(403);
      const current = await authorize(browser);
      await handoff(
        browser,
        current.result.response.backstageIdentity.token,
      ).expect(204);
    } finally {
      await restarted.stop();
    }
  });

  it('clears the handoff and refresh cookies on logout even if AAP revocation fails', async () => {
    const backend = await boot();
    try {
      const browser = request.agent(backend.server);
      const callback = await authorize(browser);
      revokeFails = true;
      const logout = await browser
        .post(`${path}/logout?env=development`)
        .set('Origin', origin)
        .set('X-Requested-With', 'XMLHttpRequest')
        .expect(200);
      expect(revoked).toBe(true);
      expect(readCookies(logout)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^portal-rhaap-handoff=;/),
          expect.stringMatching(/^rhaap-refresh-token=;/),
        ]),
      );
      await handoff(
        browser,
        callback.result.response.backstageIdentity.token,
      ).expect(403);
      const priorProof = callback.cookies
        .find(cookie => cookie.startsWith('portal-rhaap-handoff='))!
        .split(';')[0];
      await handoff(browser, callback.result.response.backstageIdentity.token)
        .set('Cookie', priorProof)
        .expect(403);
      await browser
        .get(`${path}/refresh?env=development`)
        .set('X-Requested-With', 'XMLHttpRequest')
        .expect(401);
    } finally {
      await backend.stop();
    }
  });

  it('limits recovery to a single claim and revokes it at handoff or explicit closure', async () => {
    const backend = await boot();
    try {
      const first = request.agent(backend.server);
      const second = request.agent(backend.server);
      await claim(
        first,
        await issueRecovery(Date.now() - 2000, Date.now() - 1000),
      ).expect(403);
      const credential = await issueRecovery();
      await claim(first, credential)
        .set('Origin', 'http://untrusted.test')
        .expect(403);
      await claim(first, 'wrong').expect(403);
      const claims = await Promise.all([
        claim(first, credential),
        claim(second, credential),
      ]);
      expect(claims.map(result => result.status).sort()).toEqual([204, 409]);
      const winner = claims[0].status === 204 ? first : second;
      expect((await winner.get(`${path}/lifecycle`)).body.recoveryClaimed).toBe(
        true,
      );
      await winner
        .post(`${path}/lifecycle/handoff`)
        .set('Origin', origin)
        .expect(401);
      const admin = request.agent(backend.server);
      const signedIn = await authorize(admin);
      await handoff(
        admin,
        signedIn.result.response.backstageIdentity.token,
      ).expect(204);
      await claim(first, credential).expect(403);
      expect((await winner.get(`${path}/lifecycle`)).body.recoveryClaimed).toBe(
        false,
      );

      const newCredential = await issueRecovery();
      await claim(first, newCredential).expect(204);
      await first
        .post(`${path}/lifecycle/close`)
        .set('Origin', origin)
        .expect(204);
      await claim(second, newCredential).expect(409);
      expect((await first.get(`${path}/lifecycle`)).body.recoveryClaimed).toBe(
        false,
      );
    } finally {
      await backend.stop();
    }
  });
});
