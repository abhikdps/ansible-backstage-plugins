import { isDeepStrictEqual } from 'node:util';
import {
  InvalidSetupSettings,
  type PortalSettingsRegistration,
} from '@ansible/portal-plugin-node';
import {
  portalSettingsReadPermission,
  portalSettingsUpdatePermission,
  type AdminSettingsApply,
  type AdminSettingsState,
} from '@ansible/portal-extension-common';
import type {
  HttpAuthService,
  HttpRouterService,
  LoggerService,
  PermissionsRegistryService,
  PermissionsService,
} from '@backstage/backend-plugin-api';
import type { ConfigSourceData } from '@backstage/config-loader';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import express, { type ErrorRequestHandler } from 'express';
import { settingsKey } from './crypto';
import { settingsOwners } from './owners';
import {
  readRevision,
  readLocalRestart,
  readSelection,
  saveAdminRevision,
  isLocalRestartPending,
  SettingsConflict,
  type SettingsDb,
} from './store';

export function mountAdminSettings(options: {
  db: SettingsDb;
  router: HttpRouterService;
  httpAuth: HttpAuthService;
  permissions: PermissionsService;
  registry: PermissionsRegistryService;
  operatorSources: ConfigSourceData[];
  environment: string;
  registration: PortalSettingsRegistration;
  logger: LoggerService;
  localRestart?: boolean;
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
        const state = await readSelection(db);
        if (state.selected_revision !== expectedRevision) {
          throw new SettingsConflict('Settings changed. Reload before saving.');
        }
        if (isLocalRestartPending(await readLocalRestart(db))) {
          throw new SettingsConflict(
            'The Portal is applying settings. Wait for the restart to finish.',
          );
        }
        const { document } = await readRevision(
          db,
          expectedRevision,
          key,
          decodeLegacy,
        );
        const context = {
          document,
          effective: owners.effective,
          field: owners.field,
        };
        const updated = owners.updateAdmin(section, document, patch);
        const changed = !isDeepStrictEqual(document, updated);
        const automatic =
          !!localRestart && changed && Boolean(section.automaticRestart);
        if (automatic && state.verified_revision !== expectedRevision) {
          throw new SettingsConflict(
            'Restart to apply the existing pending settings before saving this change.',
          );
        }
        if (!preview && automatic !== (restartConfirmed === true)) {
          throw new SettingsConflict(
            automatic
              ? 'Confirm the automatic restart before saving these settings.'
              : 'Automatic restart is unavailable for this edit.',
          );
        }
        if (changed) {
          await section.validateChange?.(context, updated, patch);
        }
        const apply: AdminSettingsApply = automatic
          ? await section.automaticRestart!(context, updated, patch)
          : { mode: changed ? 'manual-restart' : 'none' };
        if (preview) {
          response.json(apply);
          return;
        }
        if (!changed) {
          response.json({
            revision: expectedRevision,
            pendingRestart: state.verified_revision !== expectedRevision,
          });
          return;
        }
        const revision = await db.transaction(transaction =>
          saveAdminRevision(
            transaction,
            expectedRevision,
            environment,
            updated,
            key,
            automatic,
          ),
        );
        response.json({
          revision,
          pendingRestart: true,
          ...(automatic && { restart: { revision, state: 'queued' } }),
        });
        return;
      }
      const state = await readSelection(db);
      if (!state.selected_revision) {
        response.sendStatus(404);
        return;
      }
      const { document } = await readRevision(
        db,
        state.selected_revision,
        key,
        decodeLegacy,
      );
      const restart =
        localRestart && section.automaticRestart
          ? await readLocalRestart(db)
          : undefined;
      const showRestart =
        restart &&
        [restart.revision, restart.previousRevision].includes(
          state.selected_revision,
        );
      response.json({
        ...section.read({
          document,
          effective: owners.effective,
          field: owners.field,
        }),
        revision: state.selected_revision,
        pendingRestart: state.selected_revision !== state.verified_revision,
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
  api.use('/settings', handleError);
  router.use(api as unknown as Parameters<typeof router.use>[0]);
}
