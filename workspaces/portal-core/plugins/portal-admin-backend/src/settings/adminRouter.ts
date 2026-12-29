import { isDeepStrictEqual } from 'node:util';
import {
  aapConnectionSettings,
  validAapConnection,
  type AapConnectionValues,
  type AapSetupConnection,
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
import {
  canonicalBase,
  discoverOrganizations,
  organizationPolicy,
} from '../setup/discovery';
import { settingsKey } from './crypto';
import { settingsOwners } from './owners';
import { getScheduleMinutes } from './providerSetup';
import {
  readRevision,
  readLocalRestart,
  readSelection,
  saveAdminRevision,
  isLocalRestartPending,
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
    localRestart,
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
            frequency:
              getScheduleMinutes(repository, 'schedule.frequency') ??
              (!repository.has('schedule')
                ? getScheduleMinutes(
                    config,
                    `${owners.pahSchedulePath}.frequency`,
                  )
                : undefined),
            timeout:
              getScheduleMinutes(repository, 'schedule.timeout') ??
              (!repository.has('schedule')
                ? getScheduleMinutes(
                    config,
                    `${owners.pahSchedulePath}.timeout`,
                  )
                : undefined),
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

  function readEffectiveAap(document: SettingsDocument): AapSetupConnection {
    const config = owners.effective(document);
    return {
      baseUrl: config.getString(owners.aapPaths.baseUrl[0]),
      token: config.getString(owners.aapPaths.token[0]),
      clientId: config.getString(owners.aapPaths.clientId[0]),
      clientSecret: config.getString(owners.aapPaths.clientSecret[0]),
      checkSSL: config.getOptionalBoolean('ansible.rhaap.checkSSL') ?? true,
    };
  }

  async function checkAapRestart(
    document: SettingsDocument,
    updated: SettingsDocument,
    patch: Record<string, unknown>,
  ): Promise<AdminSettingsApply> {
    const current = readEffectiveAap(document);
    const candidate = readEffectiveAap(updated);
    const gatewayChanged =
      canonicalBase(current.baseUrl) !== canonicalBase(candidate.baseUrl);
    if (
      gatewayChanged &&
      ![patch.token, patch.clientSecret].every(
        value => typeof value === 'string' && value.trim(),
      )
    ) {
      throw new InvalidSettings(
        'Enter the service token and OAuth client secret for the new AAP gateway.',
      );
    }

    if (gatewayChanged || current.token !== candidate.token) {
      const config = owners.effective(updated);
      const allowedUrls = config.getOptionalStringArray(
        'ansible.portal.onboarding.allowedAapUrls',
      );
      const policy = organizationPolicy(config, environment);
      let available;
      try {
        available = await discoverOrganizations(
          candidate,
          allowedUrls?.length ? allowedUrls : [candidate.baseUrl],
        );
      } catch {
        throw new InvalidSettings(
          'Could not list AAP organizations. Check the AAP URL, TLS certificate, and service token.',
        );
      }
      const selected = policy.multiOrgEnabled
        ? policy.lockedOrgs
        : policy.lockedOrgs?.slice(0, 1);
      const names = new Set(available.map(org => org.name.toLowerCase()));
      if (selected?.some(name => !names.has(name))) {
        throw new InvalidSettings(
          'The new AAP connection does not have access to the Portal’s selected organizations.',
        );
      }
    }

    return {
      mode: 'automatic-restart',
      requiresSignIn:
        current.baseUrl !== candidate.baseUrl ||
        current.clientId !== candidate.clientId ||
        current.clientSecret !== candidate.clientSecret,
    };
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
        const state = await readSelection(db);
        if (state.selected_revision !== expectedRevision) {
          throw new SettingsConflict('Settings changed. Reload before saving.');
        }
        if (isLocalRestartPending(await readLocalRestart(db))) {
          throw new SettingsConflict(
            'The Portal is applying settings. Wait for the restart to finish.',
          );
        }
        const { document } = await readRevision(db, expectedRevision, key);
        const updated = updateSection(section.id, document, patch);
        const changed = !isDeepStrictEqual(document, updated);
        const automatic =
          !!localRestart && changed && section.id === aapConnectionSettings.id;
        if (automatic && state.verified_revision !== expectedRevision) {
          throw new SettingsConflict(
            'Restart to apply the existing pending settings before changing the AAP connection.',
          );
        }
        if (!preview && automatic !== (restartConfirmed === true)) {
          throw new SettingsConflict(
            automatic
              ? 'Confirm the automatic restart before saving these settings.'
              : 'Automatic restart is unavailable for this edit.',
          );
        }
        const apply: AdminSettingsApply = automatic
          ? await checkAapRestart(document, updated, patch)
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
      const { document } = await readRevision(db, state.selected_revision, key);
      const restart =
        localRestart && section.id === aapConnectionSettings.id
          ? await readLocalRestart(db)
          : undefined;
      const showRestart =
        restart &&
        [restart.revision, restart.previousRevision].includes(
          state.selected_revision,
        );
      response.json({
        ...readSection(section.id, document),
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
