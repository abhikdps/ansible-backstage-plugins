import { randomBytes } from 'node:crypto';
import {
  coreServices,
  createBackendPlugin,
  resolvePackagePath,
} from '@backstage/backend-plugin-api';
import {
  InvalidSetupSettings,
  type PortalSettingsRegistration,
  type Values,
} from '@ansible/portal-plugin-node';
import express from 'express';
import type { ErrorRequestHandler, Request, Response } from 'express';
import {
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
import { readRollout, rolloutEnabled } from '../settings/rolloutStore';
import {
  mountRolloutReadiness,
  rolloutRestart,
} from '../settings/rolloutStatus';
import { setupForms } from './contributions';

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
      settings?.enabled && settings.wizard
        ? randomBytes(16).toString('base64')
        : undefined;
    if (styleNonce)
      response.set('Content-Security-Policy', setupContentPolicy(styleNonce));
    response
      .type('html')
      .send(setupPage(active, message, settings, styleNonce));
  }
}

export function createSetupPlugin(
  setup: LocalSetup,
  registration: PortalSettingsRegistration,
) {
  return createBackendPlugin({
    pluginId: SETUP_PLUGIN_ID,
    register(env) {
      env.registerInit({
        deps: {
          config: coreServices.rootConfig,
          lifecycle: coreServices.rootLifecycle,
          database: coreServices.database,
          httpRouter: coreServices.httpRouter,
          logger: coreServices.logger,
        },
        async init({ config, database, httpRouter, lifecycle, logger }) {
          const enabled = portalSettingsEnabled(config);
          const key = enabled ? settingsKey() : undefined;
          if (enabled) await requireSettingsDatabaseFile(config);
          const db = await database.getClient();
          if (enabled) {
            await migrateSettings(db);
          }
          const sessions = await createSetupSessions(db, setup.enrollment);
          const deployed = enabled && rolloutEnabled(config);
          if (deployed) {
            let ready = false;
            mountRolloutReadiness(
              httpRouter,
              { mode: 'setup', revision: null },
              () => ready,
            );
            lifecycle.addStartupHook(async () => {
              ready = true;
            });
          }
          const environment =
            config.getOptionalString('auth.environment') ?? 'development';
          const wizard = enabled ? setup.wizard : undefined;
          const forms = setupForms(
            config,
            environment,
            wizard?.localDev ?? false,
            registration,
          );
          const profile = registration.profile;
          const legacyForm = forms.sections.find(
            form => form.id === profile?.legacyActionSection,
          );
          const settings = {
            enabled,
            wizard,
            legacyForm,
            deploymentRollout: deployed,
          };
          const expectedHost = new URL(setup.origin).host;

          function legacyDraft(
            body: Values,
            mode: 'validate' | 'discover' | 'apply',
          ) {
            if (!profile?.legacySetup)
              throw new InvalidSetupSettings(
                'This setup request is unavailable.',
              );
            return profile.legacySetup(body, mode);
          }
          const restartTarget = deployed
            ? 'the Portal deployment'
            : 'the local Portal';
          const pendingMessage =
            deployed || wizard?.localDev
              ? `Settings saved. Restarting ${restartTarget}…`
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
            const restart = deployed
              ? rolloutRestart(await readRollout(db))
              : undefined;
            response.json({
              state:
                selection?.mode === 'revision' ? 'pending-restart' : 'setup',
              ...((wizard?.localDev || deployed) &&
                selection?.selected_revision && {
                  revision: selection.selected_revision,
                }),
              ...(restart && { restart }),
            });
          });
          if (wizard) {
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
          }

          router.get('/setup', async (request, response) => {
            const selection = enabled ? await readSelection(db) : undefined;
            const pendingRestart = selection?.mode === 'revision';
            const message =
              wizard?.localDev || deployed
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
                revision:
                  wizard?.localDev || deployed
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
          if (wizard) {
            router.get(
              '/setup/contributions',
              requireSession,
              (_request, response) => {
                response.json({
                  sections: forms.sections,
                  appUrl: wizard.appUrl,
                  localDev: wizard.localDev,
                  ...(deployed && { deploymentRollout: true }),
                });
              },
            );
            router.post(
              '/setup/review',
              requireSession,
              (request, response) => {
                const modern = Object.hasOwn(request.body ?? {}, 'draft');
                forms.validateDraft(
                  modern ? request.body.draft : request.body?.contributions,
                  modern,
                );
                response.json({ valid: true });
              },
            );
            router.post(
              '/setup/actions/:section',
              requireSession,
              async (request, response) => {
                response.json(
                  await forms.action(
                    request.params.section,
                    request.body?.draft,
                    getSession(request),
                  ),
                );
              },
            );
            if (profile?.legacyActionSection) {
              const section = profile.legacyActionSection;
              router.post(
                '/setup/discover',
                requireSession,
                async (request, response) => {
                  response.json(
                    await forms.action(
                      section,
                      legacyDraft(request.body ?? {}, 'discover'),
                      getSession(request),
                      true,
                    ),
                  );
                },
              );
            }
          }
          router.post(
            '/setup/validate',
            requireSession,
            (request, response) => {
              forms.validateDraft(
                legacyDraft(request.body ?? {}, 'validate'),
                false,
                true,
              );
              reply(
                request,
                response,
                200,
                true,
                'Settings format is valid. No changes were saved.',
                settings,
              );
            },
          );
          if (key) {
            router.post(
              '/setup/apply',
              requireSession,
              async (request, response) => {
                const body = request.body ?? {};
                if (
                  body.expectedRevision !== null &&
                  body.expectedRevision !== ''
                ) {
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
                const modern = Object.hasOwn(body, 'draft');
                const draft = forms.validateDraft(
                  modern ? body.draft : legacyDraft(body, 'apply'),
                  modern || Boolean(wizard),
                  !modern,
                );
                const session = getSession(request);
                const document = await forms.prepare(draft, session);
                try {
                  const revision = await sessions.consume(
                    session,
                    transaction =>
                      saveSetupRevision(
                        transaction,
                        environment,
                        document,
                        key,
                        deployed,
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
                  if (!(failure instanceof SettingsConflict)) throw failure;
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
              reply(
                request,
                response,
                error.status,
                true,
                error.message,
                settings,
              );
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
