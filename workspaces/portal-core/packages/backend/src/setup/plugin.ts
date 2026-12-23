import {
  coreServices,
  createBackendPlugin,
} from '@backstage/backend-plugin-api';
import express from 'express';
import type { ErrorRequestHandler, Request, Response } from 'express';
import { SETUP_PATH, SETUP_PLUGIN_ID, type LocalSetup } from './config';
import { portalSettingsEnabled } from '../settings/bootstrap';
import { settingsKey } from '../settings/crypto';
import {
  migrateSettings,
  readSelection,
  saveSetupRevision,
  SettingsConflict,
} from '../settings/store';
import { setupPage } from './page';
import { createSetupSessions } from './sessions';

const cookieName = 'portal-setup-session';

function getSession(request: Request) {
  const cookies = request.headers.cookie?.split(/;\s*/) ?? [];
  const matches = cookies.filter(cookie => cookie.startsWith(`${cookieName}=`));
  const value =
    matches.length === 1 ? matches[0].slice(cookieName.length + 1) : '';
  return /^[\w-]{43}$/.test(value) ? value : '';
}

function reply(
  request: Request,
  response: Response,
  status: number,
  active: boolean,
  message?: string,
  settings?: { enabled: boolean; pendingRestart?: boolean; revision?: string },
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
    response.type('html').send(setupPage(active, message, settings));
  }
}

function aapValidationError(body?: Record<string, unknown>) {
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
      ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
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
          const db = await database.getClient();
          const enabled = portalSettingsEnabled(config);
          const key = enabled ? settingsKey() : undefined;
          if (enabled) {
            await migrateSettings(db);
          }
          const sessions = await createSetupSessions(db, setup.enrollment);
          const environment =
            config.getOptionalString('auth.environment') ?? 'development';
          const settings = { enabled };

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
              'Referrer-Policy': 'no-referrer',
              'X-Frame-Options': 'DENY',
            });
            if (
              request.method === 'POST' &&
              request.get('origin') !== setup.origin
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

          router.get('/setup', async (request, response) => {
            const pendingRestart =
              enabled && (await readSelection(db)).mode === 'revision';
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
              pendingRestart
                ? 'A revision is saved. Restart the backend to load it.'
                : undefined,
              { ...settings, pendingRestart },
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
          if (key) {
            router.post(
              '/setup/apply',
              requireSession,
              async (request, response) => {
                const error = aapValidationError(request.body);
                if (error) {
                  reply(request, response, 400, true, error, settings);
                  return;
                }
                const {
                  baseUrl,
                  token,
                  clientId,
                  clientSecret,
                  expectedRevision,
                } = request.body;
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
                try {
                  const revision = await sessions.consume(
                    getSession(request),
                    transaction =>
                      saveSetupRevision(
                        transaction,
                        environment,
                        { baseUrl, token, clientId, clientSecret },
                        key,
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
                  reply(
                    request,
                    response,
                    201,
                    false,
                    'Settings saved. Restart the backend to load the revision.',
                    {
                      ...settings,
                      pendingRestart: true,
                      revision,
                    },
                  );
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
