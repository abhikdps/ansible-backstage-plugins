import { ConfigReader } from '@backstage/config';
import {
  InvalidSetupSettings,
  type PortalSettingsRegistration,
} from '@ansible/portal-plugin-node';
import {
  portalSettingsReadPermission,
  portalSettingsUpdatePermission,
  type AdminSettingsState,
} from '@ansible/portal-extension-common';
import type {
  AuthService,
  DiscoveryService,
  HttpAuthService,
  HttpRouterService,
  LoggerService,
  PermissionsRegistryService,
  PermissionsService,
} from '@backstage/backend-plugin-api';
import type { ConfigSourceData } from '@backstage/config-loader';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import express, { type ErrorRequestHandler } from 'express';
import { createAdminChanges } from './adminChanges';
import { mountConfiguration } from './configuration';
import { createLiveChanges } from './liveChanges';
import { settingsKey } from './crypto';
import type { RolloutTarget } from './rolloutStore';
import { rolloutRestart } from './rolloutStatus';
import { settingsOwners } from './owners';
import { SettingsConflict, type SettingsDb } from './store';

const fileBaselineRevision = 'file-baseline';

export function mountAdminSettings(options: {
  db: SettingsDb;
  router: HttpRouterService;
  httpAuth: HttpAuthService;
  auth: AuthService;
  discovery: DiscoveryService;
  permissions: PermissionsService;
  registry: PermissionsRegistryService;
  operatorSources: ConfigSourceData[];
  environment: string;
  registration: PortalSettingsRegistration;
  logger: LoggerService;
  localRestart?: boolean;
  fileBaseline?: boolean;
  runningRevision?: string;
  deployment?: RolloutTarget;
  readSignInReady?: () => Promise<boolean | undefined>;
}) {
  const {
    db,
    router,
    registry,
    httpAuth,
    permissions,
    operatorSources,
    environment,
    registration,
    localRestart,
  } = options;
  const owners = settingsOwners(
    operatorSources,
    environment,
    registration,
    localRestart,
  );
  const key = settingsKey();
  const decodeLegacy = registration.profile?.decodeLegacy;

  registry.addPermissions([
    portalSettingsReadPermission,
    portalSettingsUpdatePermission,
  ]);
  const api = express.Router();
  const changes = createAdminChanges({
    db,
    owners,
    key,
    environment,
    decodeLegacy,
    localRestart,
    fileBaseline: options.fileBaseline,
    deployment: options.deployment,
    readSignInReady: options.readSignInReady,
  });
  const live = createLiveChanges({
    auth: options.auth,
    discovery: options.discovery,
    owners,
  });
  mountConfiguration({
    router: api,
    changes,
    live,
    owners,
    httpAuth,
    permissions,
    config: ConfigReader.fromConfigs(operatorSources),
    runningRevision: options.runningRevision,
    readSignInReady: options.readSignInReady,
  });
  api.post(
    ['/settings/:operationId', '/settings/:operationId/:action'],
    express.json({ limit: '16kb' }),
    async (request, response) => {
      response.set('Cache-Control', 'no-store');
      const credentials = await httpAuth.credentials(
        request as unknown as Parameters<typeof httpAuth.credentials>[0],
        {
          allow: ['user'],
        },
      );
      const operation = request.params.operationId;
      const preview = request.params.action === 'preview';
      if (request.params.action && !preview) {
        response.sendStatus(404);
        return;
      }
      const section = owners.admin.get(operation);
      if (!section) {
        response.sendStatus(404);
        return;
      }
      const saving = section.settings.saveOperationId === operation;
      if (preview && !saving) {
        response.sendStatus(404);
        return;
      }
      const [read, edit] = await permissions.authorize(
        [
          { permission: portalSettingsReadPermission },
          { permission: portalSettingsUpdatePermission },
        ],
        { credentials },
      );
      if (
        read.result !== AuthorizeResult.ALLOW ||
        (saving && edit.result !== AuthorizeResult.ALLOW)
      ) {
        response.sendStatus(403);
        return;
      }
      if (saving) {
        const { expectedRevision, patch, restartConfirmed } =
          request.body ?? {};
        if (
          typeof expectedRevision !== 'string' ||
          !patch ||
          typeof patch !== 'object' ||
          Array.isArray(patch) ||
          !Object.keys(patch).length
        ) {
          throw new InvalidSetupSettings(
            'Supply a revision and at least one changed setting.',
          );
        }
        if (section.live) {
          const snapshot = await live.load(section);
          const prepared = await live.prepare(
            section,
            snapshot,
            patch,
            expectedRevision,
          );
          response.json(
            preview
              ? { mode: prepared.mode }
              : await live.save(
                  section,
                  snapshot,
                  prepared,
                  credentials.principal.userEntityRef,
                  restartConfirmed === true,
                ),
          );
          return;
        }
        const snapshot = await changes.load();
        if (
          (snapshot.state.selected_revision ?? fileBaselineRevision) !==
          expectedRevision
        ) {
          throw new SettingsConflict('Settings changed. Reload before saving.');
        }
        const prepared = await changes.prepare(snapshot, [
          { binding: section, patch },
        ]);
        if (preview) {
          response.json(prepared.apply);
          return;
        }
        const saved = await changes.save(
          snapshot,
          prepared,
          restartConfirmed === true,
          credentials.principal.userEntityRef,
          'settings.save',
        );
        response.json({
          ...saved,
          revision: saved.revision ?? fileBaselineRevision,
        });
        return;
      }
      if (section.live) {
        const snapshot = await live.load(section);
        response.json({
          ...live.state(section, snapshot),
          revision: snapshot.live.desiredVersion,
          pendingRestart: false,
          canEdit: edit.result === AuthorizeResult.ALLOW,
          supportsApplyPreview: true,
        } satisfies AdminSettingsState);
        return;
      }
      const { state, document, restart: local, rollout } = await changes.load();
      const localActivation =
        localRestart && section.automaticRestart ? local : undefined;
      const restart = options.deployment
        ? rolloutRestart(rollout)
        : localActivation;
      const showRestart =
        restart &&
        (options.deployment ||
          [local?.revision, local?.previousRevision].includes(
            state.selected_revision ?? undefined,
          ));
      response.json({
        ...section.read({
          document,
          effective: owners.effective,
          field: owners.field,
        }),
        revision: state.selected_revision ?? fileBaselineRevision,
        pendingRestart:
          state.selected_revision !== null &&
          state.selected_revision !== state.verified_revision,
        canEdit: edit.result === AuthorizeResult.ALLOW,
        supportsApplyPreview: true,
        ...(showRestart && {
          restart: { revision: restart.revision, state: restart.state },
        }),
      } satisfies AdminSettingsState);
    },
  );
  const handleError: ErrorRequestHandler = (
    error,
    _request,
    response,
    next,
  ) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    if (
      error instanceof InvalidSetupSettings ||
      error instanceof SettingsConflict
    ) {
      response
        .status(error instanceof SettingsConflict ? 409 : 400)
        .json({ message: error.message });
      return;
    }
    const status = [400, 401, 403, 413].includes(
      error.status || error.statusCode,
    )
      ? error.status || error.statusCode
      : 500;
    if (status === 500) options.logger.error('Portal settings request failed.');
    response
      .status(status)
      .json({ message: 'Unable to process settings request.' });
  };
  api.use(['/settings', '/configuration'], handleError);
  router.use(api as unknown as Parameters<typeof router.use>[0]);
}
