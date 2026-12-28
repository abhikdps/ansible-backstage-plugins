import { isDeepStrictEqual } from 'node:util';
import {
  aapConnectionSettings,
  validAapConnection,
  type AapConnectionValues,
} from '@ansible/aap-common';
import {
  pahRepositorySettings,
  validPahSchedule,
} from '@ansible/automation-content-common';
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
  readSelection,
  saveAdminRevision,
  SettingsConflict,
  type SettingsDb,
  type SettingsDocument,
} from './store';

class InvalidSettings extends Error {}
const secretFields = new Set(['token', 'clientSecret']);

export function mountAdminSettings(options: {
  db: SettingsDb;
  router: HttpRouterService;
  httpAuth: HttpAuthService;
  permissions: PermissionsService;
  registry: PermissionsRegistryService;
  operatorSources: ConfigSourceData[];
  environment: string;
  logger: LoggerService;
}) {
  const {
    db,
    router,
    registry,
    httpAuth,
    permissions,
    operatorSources,
    environment,
  } = options;
  const owners = settingsOwners(operatorSources, environment);
  const key = settingsKey();
  const sections = [aapConnectionSettings];
  if (owners.pahEnabled) sections.push(pahRepositorySettings);

  function readSection(section: string, document: SettingsDocument) {
    const config = owners.effective(document);
    const fields: AdminSettingsState['fields'] = {};
    const values: Record<string, unknown> = {};
    if (section === aapConnectionSettings.id) {
      for (const [name, paths] of Object.entries(owners.aapPaths)) {
        const field = owners.field(paths);
        const value = config.getOptionalString(paths[0]);
        if (secretFields.has(name)) {
          field.secretPresent = Boolean(value);
        } else {
          values[name] = value;
        }
        fields[name] = field;
      }
    } else {
      values.repositories =
        config
          .getOptionalConfigArray(owners.repositoriesPath)
          ?.map(repository => ({
            name: repository.getString('name'),
            frequency: repository.getOptionalNumber(
              'schedule.frequency.minutes',
            ),
            timeout: repository.getOptionalNumber('schedule.timeout.minutes'),
          })) ?? [];
      fields.repositories = owners.field([owners.repositoriesPath]);
    }
    return { values, fields };
  }

  function updateSection(
    section: string,
    document: SettingsDocument,
    patch: Record<string, unknown>,
  ) {
    if (section === pahRepositorySettings.id) {
      if (owners.field([owners.repositoriesPath]).locked) {
        throw new InvalidSettings(
          'Operator configuration owns the PAH repository list.',
        );
      }
      if (!validPahSchedule(patch)) {
        throw new InvalidSettings(
          'Enter a repository name and a timeout no greater than the sync interval.',
        );
      }
      const { name, frequency, timeout } = patch;
      const previous = document.pah ?? [];
      const edited = { name, frequency, timeout };
      const pah = previous.some(repository => repository.name === name)
        ? previous.map(repository =>
            repository.name === name ? edited : repository,
          )
        : [...previous, edited];
      return { ...document, pah };
    }

    const aap = { ...document.aap };
    for (const [name, value] of Object.entries(patch)) {
      if (!Object.hasOwn(owners.aapPaths, name) || typeof value !== 'string') {
        throw new InvalidSettings('Unknown AAP setting or invalid value.');
      }
      const field = name as keyof AapConnectionValues;
      if (secretFields.has(field) && !value.trim()) continue;
      if (owners.field(owners.aapPaths[field]).locked) {
        throw new InvalidSettings(
          'Operator configuration owns one or more submitted fields.',
        );
      }
      aap[field] = value;
    }
    if (!validAapConnection(aap)) {
      throw new InvalidSettings(
        'Enter a valid AAP URL and complete connection credentials.',
      );
    }
    return { ...document, aap };
  }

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
      const section = sections.find(
        item =>
          item.getOperationId === operation ||
          item.saveOperationId === operation,
      );
      if (!section) {
        response.sendStatus(404);
        return;
      }
      const saving = section.saveOperationId === operation;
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
          throw new InvalidSettings(
            'Supply a revision and at least one changed setting.',
          );
        }
        if (restartConfirmed === true) {
          throw new SettingsConflict(
            'Automatic restart is unavailable for this deployment.',
          );
        }
        if (preview) {
          const state = await readSelection(db);
          if (state.selected_revision !== expectedRevision) {
            throw new SettingsConflict(
              'Settings changed. Reload before saving.',
            );
          }
          const { document } = await readRevision(db, expectedRevision, key);
          const updated = updateSection(section.id, document, patch);
          const mode = isDeepStrictEqual(document, updated)
            ? 'none'
            : 'manual-restart';
          response.json({ mode } satisfies AdminSettingsApply);
          return;
        }
        const revision = await db.transaction(async transaction => {
          const state = await readSelection(transaction);
          if (state.selected_revision !== expectedRevision) {
            throw new SettingsConflict(
              'Settings changed. Reload before saving.',
            );
          }
          const { document } = await readRevision(
            transaction,
            expectedRevision,
            key,
          );
          return saveAdminRevision(
            transaction,
            expectedRevision,
            environment,
            updateSection(section.id, document, patch),
            key,
          );
        });
        response.json({ revision, pendingRestart: true });
        return;
      }
      const state = await readSelection(db);
      if (!state.selected_revision) {
        response.sendStatus(404);
        return;
      }
      const { document } = await readRevision(db, state.selected_revision, key);
      response.json({
        ...readSection(section.id, document),
        revision: state.selected_revision,
        pendingRestart: state.selected_revision !== state.verified_revision,
        canEdit: edit.result === AuthorizeResult.ALLOW,
        supportsApplyPreview: true,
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
    if (error instanceof InvalidSettings || error instanceof SettingsConflict) {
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
