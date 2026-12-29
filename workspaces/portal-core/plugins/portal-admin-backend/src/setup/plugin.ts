import { randomBytes } from 'node:crypto';
import {
  coreServices,
  createBackendPlugin,
  resolvePackagePath,
} from '@backstage/backend-plugin-api';
import type { AapSetupConnection } from '@ansible/aap-common';
import express from 'express';
import type { ErrorRequestHandler, Request, Response } from 'express';
import {
  isLoopback,
  requireSettingsDatabaseFile,
  SETUP_PATH,
  SETUP_PLUGIN_ID,
  type LocalSetup,
} from './config';
import { portalSettingsEnabled } from '../settings/bootstrap';
import { settingsKey } from '../settings/crypto';
import {
  migrateSettings,
  readSelection,
  saveSetupRevision,
  SettingsConflict,
} from '../settings/store';
import { setupPage, type SetupPageSettings } from './page';
import { createSetupSessions } from './sessions';
import {
  canonicalBase,
  discoverOrganizations,
  organizationPolicy,
  selectOrganizations,
} from './discovery';
import { wizardScript } from './wizardScript';
import {
  connectionFingerprint,
  InvalidSetupSettings,
  setupForms,
} from './contributions';

const cookieName = 'portal-setup-session';

function getSession(request: Request) {
  const cookies = request.headers.cookie?.split(/;\s*/) ?? [];
  const matches = cookies.filter(cookie => cookie.startsWith(`${cookieName}=`));
  const value =
    matches.length === 1 ? matches[0].slice(cookieName.length + 1) : '';
  return /^[\w-]{43}$/.test(value) ? value : '';
}

function setupContentPolicy(styleNonce?: string) {
  const style = styleNonce ? `'self' 'nonce-${styleNonce}'` : "'self'";
  return `default-src 'none'; script-src 'self'; style-src ${style}; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
}

function reply(
  request: Request,
  response: Response,
  status: number,
  active: boolean,
  message?: string,
  settings?: SetupPageSettings,
) {
  response.status(status);
  if (request.accepts(['html', 'json']) === 'json') {
    response.json({
      setupRequired: true,
      claimed: active,
      ...(message && { message }),
      ...(settings?.pendingRestart && { pendingRestart: true }),
      ...(settings?.revision && { revision: settings.revision }),
    });
  } else {
    // React Aria reads the document nonce for its interaction styles.
    const styleNonce =
      settings?.enabled && settings.wizard?.localDev
        ? randomBytes(16).toString('base64')
        : undefined;
    if (styleNonce)
      response.set('Content-Security-Policy', setupContentPolicy(styleNonce));
    response
      .type('html')
      .send(setupPage(active, message, settings, styleNonce));
  }
}

function aapValidationError(body?: Record<string, unknown>, localDev = false) {
  if (
    typeof body?.baseUrl !== 'string' ||
    ['token', 'clientId', 'clientSecret'].some(key => {
      const value = body?.[key];
      return typeof value !== 'string' || !value.trim() || value.length > 2048;
    })
  ) {
    return 'Enter the AAP URL, service token, OAuth client ID and OAuth client secret.';
  }
  try {
    const url = new URL(body.baseUrl);
    const localHttp =
      url.protocol === 'http:' &&
      (isLoopback(url.hostname) || (!localDev && url.hostname === 'localhost'));
    if (
      (url.protocol === 'https:' || localHttp) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    ) {
      return undefined;
    }
  } catch {
    // The submitted connection details are deliberately excluded from errors.
  }
  return 'Enter a valid HTTPS AAP URL or an HTTP loopback URL, without credentials, a query or a fragment.';
}

export function createSetupPlugin(setup: LocalSetup) {
  return createBackendPlugin({
    pluginId: SETUP_PLUGIN_ID,
    register(env) {
      env.registerInit({
        deps: {
          config: coreServices.rootConfig,
          database: coreServices.database,
          httpRouter: coreServices.httpRouter,
          logger: coreServices.logger,
        },
        async init({ config, database, httpRouter, logger }) {
          const enabled = portalSettingsEnabled(config);
          const key = enabled ? settingsKey() : undefined;
          if (enabled) await requireSettingsDatabaseFile(config);
          const db = await database.getClient();
          if (enabled) {
            await migrateSettings(db);
          }
          const sessions = await createSetupSessions(db, setup.enrollment);
          const environment =
            config.getOptionalString('auth.environment') ?? 'development';
          const wizard = enabled ? setup.wizard : undefined;
          const forms = wizard?.localDev
            ? setupForms(config, environment, true)
            : undefined;
          const settings = { enabled, wizard };
          const policy = organizationPolicy(config, environment);
          const expectedHost = new URL(setup.origin).host;
          let checkedConnection:
            | { session: string; fingerprint: string }
            | undefined;
          function connectionFrom(
            body: Record<string, unknown>,
          ): AapSetupConnection {
            const { baseUrl, token, clientId, clientSecret } = body;
            const connection = {
              baseUrl,
              token,
              clientId,
              clientSecret,
            } as AapSetupConnection;
            return forms?.resolveConnection(connection, body) ?? connection;
          }
          const pendingMessage = wizard?.localDev
            ? 'Settings saved. Restarting the local Portal…'
            : 'Settings saved. Restart the backend to load the revision.';

          const cookieOptions = {
            httpOnly: true,
            sameSite: 'strict' as const,
            secure: setup.origin.startsWith('https:'),
            path: SETUP_PATH,
          };

          const router = express.Router({ strict: true });
          router.use('/setup', (request, response, next) => {
            response.set({
              'Cache-Control': 'no-store',
              // Preserve Origin on same-origin form submissions without sending
              // a referrer when the operator leaves the setup origin.
              'Referrer-Policy': 'same-origin',
              'X-Frame-Options': 'DENY',
              'Content-Security-Policy': setupContentPolicy(),
            });
            if (
              (wizard?.localDev && request.get('host') !== expectedHost) ||
              (request.method === 'POST' &&
                request.get('origin') !== setup.origin)
            ) {
              reply(
                request,
                response,
                403,
                false,
                'The request must come from the local setup page.',
              );
              return;
            }
            next();
          });
          router.use(
            '/setup',
            express.urlencoded({ extended: false, limit: '16kb' }),
          );
          router.use('/setup', express.json({ limit: '16kb' }));

          router.get('/setup/status', async (_request, response) => {
            const selection = enabled ? await readSelection(db) : undefined;
            response.json({
              state:
                selection?.mode === 'revision' ? 'pending-restart' : 'setup',
              ...(wizard?.localDev &&
                selection?.selected_revision && {
                  revision: selection.selected_revision,
                }),
            });
          });
          if (forms) {
            for (const asset of ['wizard.js', 'wizard.css']) {
              router.get(`/setup/${asset}`, (_request, response) => {
                response.sendFile(
                  resolvePackagePath(
                    '@ansible/portal-admin-backend',
                    'dist/setup-wizard',
                    asset,
                  ),
                );
              });
            }
          } else if (wizard) {
            router.get('/setup/wizard.js', (_request, response) =>
              response.type('js').send(wizardScript),
            );
            router.get('/setup/wizard.css', (_request, response) =>
              response
                .type('css')
                .send(
                  'body{margin:0;background:#f4f5f6;color:#151515;font:1rem/1.5 system-ui}main{max-width:44rem;margin:4vh auto;padding:clamp(1rem,5vw,3rem);background:#fff;border-radius:.5rem}label{display:block;margin:.65rem 0}input:not([type=checkbox],[type=radio]){display:block;width:100%;max-width:34rem;padding:.5rem;box-sizing:border-box}button{font:inherit;padding:.45rem .85rem;margin:.5rem .5rem .5rem 0}form+form{margin-top:1rem}code{overflow-wrap:anywhere}p:empty{display:none}',
                ),
            );
          }

          router.get('/setup', async (request, response) => {
            const selection = enabled ? await readSelection(db) : undefined;
            const pendingRestart = selection?.mode === 'revision';
            const message = wizard?.localDev
              ? pendingMessage
              : 'A revision is saved. Restart the backend to load it.';
            const session = getSession(request);
            reply(
              request,
              response,
              200,
              Boolean(
                !pendingRestart &&
                  session &&
                  (await sessions.isActive(session)),
              ),
              pendingRestart ? message : undefined,
              {
                ...settings,
                pendingRestart,
                revision: wizard?.localDev
                  ? (selection?.selected_revision ?? undefined)
                  : undefined,
              },
            );
          });
          router.post('/setup/claim', async (request, response) => {
            if (enabled && (await readSelection(db)).mode !== 'setup') {
              reply(
                request,
                response,
                409,
                false,
                'A revision is already saved.',
                { ...settings, pendingRestart: true },
              );
              return;
            }
            const token: unknown = request.body?.token;
            const claim =
              typeof token === 'string' && /^[\w-]{43}$/.test(token)
                ? await sessions.claim(token)
                : undefined;
            if (!claim) {
              reply(
                request,
                response,
                403,
                false,
                'The enrollment token is invalid, expired or already claimed.',
              );
              return;
            }
            response.cookie(cookieName, claim.session, {
              ...cookieOptions,
              expires: new Date(claim.expiresAt),
            });
            if (request.accepts(['html', 'json']) === 'json') {
              reply(request, response, 200, true, undefined, settings);
            } else {
              response.redirect(303, SETUP_PATH);
            }
          });

          const requireSession: express.RequestHandler = async (
            request,
            response,
            next,
          ) => {
            const session = getSession(request);
            if (!session || !(await sessions.isActive(session))) {
              reply(
                request,
                response,
                401,
                false,
                'Claim a setup session first.',
              );
              return;
            }
            next();
          };
          if (forms && wizard) {
            router.get(
              '/setup/contributions',
              requireSession,
              (_request, response) => {
                response.json({
                  sections: forms.sections,
                  appUrl: wizard.appUrl,
                  callbackUrl: wizard.callbackUrl,
                });
              },
            );
            router.post(
              '/setup/review',
              requireSession,
              (request, response) => {
                forms.validateDraft(request.body?.contributions);
                response.json({ valid: true });
              },
            );
          }
          router.post(
            '/setup/validate',
            requireSession,
            (request, response) => {
              const error = aapValidationError(request.body);
              reply(
                request,
                response,
                error ? 400 : 200,
                true,
                error ?? 'Settings format is valid. No changes were saved.',
                settings,
              );
            },
          );
          if (wizard) {
            router.post(
              '/setup/discover',
              requireSession,
              async (request, response) => {
                const invalid = aapValidationError(
                  request.body,
                  wizard.localDev,
                );
                if (invalid) {
                  reply(request, response, 400, true, invalid, settings);
                  return;
                }
                const connection = connectionFrom(request.body);
                try {
                  const target = canonicalBase(connection.baseUrl);
                  const organizations = await discoverOrganizations(
                    connection,
                    wizard.localDev ? [target] : wizard.allowedAapUrls,
                  );
                  if (wizard.localDev) {
                    checkedConnection = {
                      session: getSession(request),
                      fingerprint: connectionFingerprint(connection),
                    };
                  }
                  response.json({ organizations, policy });
                } catch {
                  reply(
                    request,
                    response,
                    422,
                    true,
                    wizard.localDev
                      ? 'Could not list AAP organizations. Check the AAP URL, TLS certificate, and service token.'
                      : 'Could not list AAP organizations. Check the approved AAP URL and service token.',
                    settings,
                  );
                }
              },
            );
          }
          if (key) {
            router.post(
              '/setup/apply',
              requireSession,
              async (request, response) => {
                const error = aapValidationError(
                  request.body,
                  wizard?.localDev,
                );
                if (error) {
                  reply(request, response, 400, true, error, settings);
                  return;
                }
                const { expectedRevision } = request.body;
                if (expectedRevision !== null && expectedRevision !== '') {
                  reply(
                    request,
                    response,
                    409,
                    true,
                    'Setup expects an empty saved revision.',
                    settings,
                  );
                  return;
                }
                const candidate = connectionFrom(request.body);
                const contributions = forms?.validateDraft(
                  request.body.contributions,
                );
                let identity: ReturnType<typeof selectOrganizations>;
                if (wizard) {
                  const target = canonicalBase(candidate.baseUrl);
                  if (
                    wizard.localDev &&
                    (checkedConnection?.session !== getSession(request) ||
                      checkedConnection.fingerprint !==
                        connectionFingerprint(candidate))
                  ) {
                    reply(
                      request,
                      response,
                      422,
                      true,
                      'Check the connection to this AAP gateway before saving.',
                      settings,
                    );
                    return;
                  }
                  try {
                    const organizations = await discoverOrganizations(
                      candidate,
                      wizard.localDev ? [target] : wizard.allowedAapUrls,
                    );
                    identity = selectOrganizations(
                      request.body.organizations,
                      organizations,
                      policy,
                    );
                  } catch {
                    reply(
                      request,
                      response,
                      422,
                      true,
                      'Could not verify the selected AAP organizations.',
                      settings,
                    );
                    return;
                  }
                  if (!identity) {
                    reply(
                      request,
                      response,
                      400,
                      true,
                      'Select organizations allowed by the service token and deployment policy.',
                      settings,
                    );
                    return;
                  }
                }
                try {
                  const revision = await sessions.consume(
                    getSession(request),
                    transaction =>
                      saveSetupRevision(
                        transaction,
                        environment,
                        candidate,
                        key,
                        identity,
                        contributions,
                      ),
                  );
                  if (!revision) {
                    reply(
                      request,
                      response,
                      401,
                      false,
                      'Claim a setup session first.',
                      settings,
                    );
                    return;
                  }
                  response.clearCookie(cookieName, cookieOptions);
                  reply(request, response, 201, false, pendingMessage, {
                    ...settings,
                    pendingRestart: true,
                    revision,
                  });
                } catch (failure) {
                  if (!(failure instanceof SettingsConflict)) {
                    throw failure;
                  }
                  reply(
                    request,
                    response,
                    409,
                    false,
                    failure.message,
                    settings,
                  );
                }
              },
            );
          }
          router.post(
            '/setup/end',
            requireSession,
            async (request, response) => {
              await sessions.end(getSession(request));
              response.clearCookie(cookieName, cookieOptions);
              if (request.accepts(['html', 'json']) === 'json') {
                reply(request, response, 200, false);
              } else {
                response.redirect(303, SETUP_PATH);
              }
            },
          );

          const handleError: ErrorRequestHandler = (
            error,
            request,
            response,
            _next,
          ) => {
            if (error instanceof InvalidSetupSettings) {
              reply(request, response, 400, true, error.message, settings);
              return;
            }
            const status = [400, 413].includes(error.status)
              ? error.status
              : 500;
            if (status === 500) {
              logger.error('Local setup request failed.');
            }
            reply(
              request,
              response,
              status,
              false,
              'Unable to process the setup request.',
            );
          };
          router.use(handleError);
          // These routes apply their own enrollment, origin and session checks.
          httpRouter.addAuthPolicy({
            path: '/setup',
            allow: 'unauthenticated',
          });
          httpRouter.use(
            router as unknown as Parameters<typeof httpRouter.use>[0],
          );
          logger.info(
            `Local setup is available at ${setup.origin}${SETUP_PATH}.`,
          );
        },
      });
    },
  });
}
