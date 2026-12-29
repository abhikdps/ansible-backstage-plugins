import { randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  type AuthService,
  type HttpAuthService,
  type HttpRouterService,
  type LoggerService,
  type PermissionsService,
} from '@backstage/backend-plugin-api';
import {
  portalSettingsReadPermission,
  portalSettingsUpdatePermission,
} from '@ansible/portal-extension-common';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { AuthenticationError } from '@backstage/errors';
import express from 'express';
import type { OAuthAuthenticatorAuthenticateInput } from '@backstage/plugin-auth-node';
import type { Config } from '@backstage/config';
import type { RhaapProviderConfig } from '../rhaapProviderConfig';
import type { LifecycleStore } from './store';
import { digest, equal, readRecoveryCredential } from './recoveryCredential';

const path = '/rhaap/lifecycle';
const cookiePath = '/api/auth/rhaap';
const proofCookie = 'portal-rhaap-handoff';
const recoveryCookie = 'portal-rhaap-recovery';
const proofLifetime = 5 * 60 * 1000;
const logoutCheckTimeout = 2_000;
export type CallbackResponse = NonNullable<
  OAuthAuthenticatorAuthenticateInput['req']['res']
>;

function readCookie(cookieHeader: string | undefined, name: string) {
  const prefix = `${name}=`;
  const matches = cookieHeader
    ?.split(/;\s*/)
    .filter(value => value.startsWith(prefix));
  return matches?.length === 1 ? matches[0].slice(prefix.length) : '';
}

async function acceptsLogoutReturn(destination: URL) {
  try {
    const response = await fetch(destination, {
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(logoutCheckTimeout),
    });
    await response.body?.cancel();
    return response.status === 200;
  } catch {
    return false;
  }
}

export function mountLifecycle({
  config,
  store,
  auth,
  httpAuth,
  permissions,
  httpRouter,
  logger,
  browserLogout,
}: {
  config: Config;
  store: LifecycleStore;
  auth: AuthService;
  httpAuth: HttpAuthService;
  permissions: PermissionsService;
  httpRouter: HttpRouterService;
  logger: LoggerService;
  browserLogout?: Pick<RhaapProviderConfig, 'host' | 'clientId'>;
}) {
  const backend = new URL(config.getString('backend.baseUrl'));
  const app = new URL(config.getString('app.baseUrl'));
  const credentialFile = config.getOptionalString(
    'ansible.portal.authLifecycle.recoveryCredentialFile',
  );
  if (credentialFile && !isAbsolute(credentialFile)) {
    throw new Error(
      'Use an absolute path for the Portal recovery credential file.',
    );
  }
  for (const url of [backend, app]) {
    if (
      url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      )
    ) {
      throw new Error(
        'Use HTTPS or a local loopback URL for Portal authentication lifecycle.',
      );
    }
  }
  const cookies = {
    httpOnly: true,
    secure: backend.protocol === 'https:',
    sameSite: 'lax' as const,
    path: cookiePath,
  };
  async function recoveryCredential(cutoff: number) {
    const credential = await readRecoveryCredential(credentialFile).catch(
      () => undefined,
    );
    return credential && credential.issuedAt > cutoff ? credential : undefined;
  }

  const api = express.Router();
  api.use(path, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method === 'POST' && req.get('origin') !== app.origin) {
      res.sendStatus(403);
      return;
    }
    next();
  });
  api.get(path, async (req, res) => {
    const state = await store.read();
    if (!state) {
      res.sendStatus(409);
      return;
    }
    const credential = await recoveryCredential(Number(state.recovery_cutoff));
    const session = readCookie(req.get('cookie'), recoveryCookie);
    const claimed = Boolean(
      credential &&
        session &&
        (await store.hasSession(credential.hash, digest(session))),
    );
    const available = Boolean(
      credential && (await store.available(credential.hash)),
    );
    res.json({
      ready: Boolean(state.ready),
      recoveryAvailable: available,
      recoveryClaimed: claimed,
    });
  });
  if (browserLogout) {
    const gateway = new URL(browserLogout.host);
    if (
      !['http:', 'https:'].includes(gateway.protocol) ||
      gateway.username ||
      gateway.password ||
      gateway.search ||
      gateway.hash
    ) {
      throw new Error('AAP browser logout requires a valid gateway URL.');
    }
    const destination = new URL('/o/logout/', gateway);
    destination.searchParams.set('client_id', browserLogout.clientId);
    const portalReturn = new URL(app.origin);
    portalReturn.pathname = app.pathname;
    const destinationWithReturn = new URL(destination);
    destinationWithReturn.searchParams.set(
      'post_logout_redirect_uri',
      portalReturn.href,
    );
    const route = `${path}/browser-logout`;
    api.get(route, async (_req, res) => {
      res.set('Referrer-Policy', 'no-referrer');
      // AAP checks registration on the confirmation GET before any session ends.
      const returnAllowed = await acceptsLogoutReturn(destinationWithReturn);
      res.redirect(
        returnAllowed ? destinationWithReturn.href : destination.href,
      );
    });
    httpRouter.addAuthPolicy({ path: route, allow: 'unauthenticated' });
  }
  api.post(`${path}/handoff`, async (req, res) => {
    const request = req as unknown as Parameters<
      typeof httpAuth.credentials
    >[0];
    const credentials = await httpAuth.credentials(request, {
      allow: ['user'],
    });
    if (!auth.isPrincipal(credentials, 'user'))
      throw new AuthenticationError('Sign in with AAP.');
    const token = req.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
    const proof = readCookie(req.get('cookie'), proofCookie);
    if (
      !token ||
      !proof ||
      !(await store.hasProof(digest(proof), digest(token)))
    ) {
      res.sendStatus(403);
      return;
    }
    const decisions = await permissions.authorize(
      [
        { permission: portalSettingsReadPermission },
        { permission: portalSettingsUpdatePermission },
      ],
      { credentials },
    );
    if (
      decisions.length !== 2 ||
      decisions.some(decision => decision.result !== AuthorizeResult.ALLOW)
    ) {
      res.sendStatus(403);
      return;
    }
    if (!(await store.complete(digest(proof), digest(token)))) {
      res.sendStatus(409);
      return;
    }
    res.clearCookie(proofCookie, cookies);
    res.clearCookie(recoveryCookie, cookies);
    logger.info('Portal OAuth handoff completed.', {
      user: credentials.principal.userEntityRef,
    });
    res.sendStatus(204);
  });
  api.post(
    `${path}/claim`,
    express.json({ limit: '1kb' }),
    async (req, res) => {
      const state = await store.read();
      const submitted = req.body?.credential;
      const credential =
        state && (await recoveryCredential(Number(state.recovery_cutoff)));
      if (
        !credential ||
        typeof submitted !== 'string' ||
        !equal(digest(submitted), credential.hash)
      ) {
        res.sendStatus(403);
        return;
      }
      const session = randomBytes(32).toString('base64url');
      if (
        !(await store.claim(
          credential.hash,
          digest(session),
          credential.issuedAt,
          credential.expiresAt,
        ))
      ) {
        res.sendStatus(409);
        return;
      }
      res.cookie(recoveryCookie, session, {
        ...cookies,
        maxAge: credential.expiresAt - Date.now(),
      });
      logger.info('Portal local recovery credential claimed.');
      res.sendStatus(204);
    },
  );
  api.post(`${path}/close`, async (req, res) => {
    const state = await store.read();
    const credential =
      state && (await recoveryCredential(Number(state.recovery_cutoff)));
    const session = readCookie(req.get('cookie'), recoveryCookie);
    if (
      credential &&
      session &&
      (await store.close(credential.hash, digest(session)))
    ) {
      logger.info('Portal local recovery session closed.');
    }
    res.clearCookie(recoveryCookie, cookies);
    res.sendStatus(204);
  });

  for (const route of [path, `${path}/claim`, `${path}/close`]) {
    httpRouter.addAuthPolicy({ path: route, allow: 'unauthenticated' });
  }
  httpRouter.use(api as any);

  return {
    async canRefresh() {
      return Boolean((await store.read())?.ready);
    },
    async canRefreshRedirect(cookie: string | undefined, refresh: string) {
      const proof = readCookie(cookie, proofCookie);
      return (
        !!proof && store.canRefreshRedirect(digest(proof), digest(refresh))
      );
    },
    async bindRedirectToken(
      cookie: string | undefined,
      refresh: string,
      newRefresh: string,
      principal: string,
      token: string,
    ) {
      const proof = readCookie(cookie, proofCookie);
      return (
        !!proof &&
        store.bindRedirectToken(
          digest(proof),
          digest(refresh),
          digest(newRefresh),
          principal,
          digest(token),
        )
      );
    },
    async issue(
      response: CallbackResponse,
      token: string,
      redirect?: { refreshToken: string; principal: string },
    ) {
      const state = await store.read();
      if (!state || state.ready) return;
      const session = randomBytes(32).toString('base64url');
      await store.issue(
        digest(session),
        digest(token),
        Date.now() + proofLifetime,
        redirect && {
          refresh: digest(redirect.refreshToken),
          principal: redirect.principal,
        },
      );
      response.cookie(proofCookie, session, {
        ...cookies,
        maxAge: proofLifetime,
      });
    },
    async clear(response: CallbackResponse, cookieHeader: string | undefined) {
      response.clearCookie(proofCookie, cookies);
      const session = readCookie(cookieHeader, proofCookie);
      if (session) await store.revokeProof(digest(session));
    },
  };
}
