import express, { type Router } from 'express';
import { isDeepStrictEqual } from 'node:util';
import type { Config } from '@backstage/config';
import type {
  HttpAuthService,
  PermissionsService,
} from '@backstage/backend-plugin-api';
import {
  portalSettingsReadPermission,
  portalSettingsUpdatePermission,
  type AdminSettingsState,
  type SetupSettingField,
} from '@ansible/portal-extension-common';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { InvalidSetupSettings, type Values } from '@ansible/portal-plugin-node';
import type { AdminChange, createAdminChanges } from './adminChanges';
import type { createLiveChanges } from './liveChanges';
import type { settingsOwners } from './owners';
import { SettingsConflict } from './store';
import { rolloutRestart } from './rolloutStatus';

type Owners = ReturnType<typeof settingsOwners>;
type Binding = NonNullable<ReturnType<Owners['headless']['get']>>;
type Snapshot = Awaited<
  ReturnType<ReturnType<typeof createAdminChanges>['load']>
>;

function record(value: unknown): Values {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidSetupSettings('Expected a settings mapping.');
  }
  return value as Values;
}

function keysOnly(value: Values, keys: string[]) {
  if (Object.keys(value).some(key => !keys.includes(key))) {
    throw new InvalidSetupSettings('The request contains unsupported fields.');
  }
}

function strings(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some(entry => typeof entry !== 'string') ||
    new Set(value).size !== value.length
  ) {
    throw new InvalidSetupSettings('Supply a nonempty list of unique names.');
  }
  return value;
}

function manifest(input: unknown) {
  const document = record(input);
  keysOnly(document, ['version', 'sections', 'sectionVersions']);
  if (document.version !== 1)
    throw new InvalidSetupSettings('Unsupported settings manifest version.');
  const sections = record(document.sections);
  const versions = record(document.sectionVersions ?? {});
  keysOnly(versions, Object.keys(sections));
  return { sections, versions };
}

// Read only fields explicitly declared portable by the owner, including nested rows.
function portableValue(
  schema: SetupSettingField | undefined,
  value: unknown,
): unknown {
  if (schema?.type === 'array' && Array.isArray(value)) {
    return value
      .filter(item => item && typeof item === 'object' && !Array.isArray(item))
      .map(item =>
        Object.fromEntries(
          Object.entries(schema.items.properties).flatMap(([key, field]) => {
            const entry = portableValue(field, item[key]);
            return entry === undefined ? [] : [[key, entry]];
          }),
        ),
      );
  }
  if (schema?.type === 'string' && typeof value === 'string') return value;
  if (schema?.type === 'boolean' && typeof value === 'boolean') return value;
  if (
    schema?.type === 'integer' &&
    typeof value === 'number' &&
    Number.isSafeInteger(value)
  )
    return value;
  return undefined;
}

export function mountConfiguration(options: {
  router: Router;
  changes: ReturnType<typeof createAdminChanges>;
  live: ReturnType<typeof createLiveChanges>;
  owners: Owners;
  config: Config;
  httpAuth: HttpAuthService;
  permissions: PermissionsService;
  runningRevision?: string;
  readSignInReady?: () => Promise<boolean | undefined>;
}) {
  const {
    router,
    changes,
    live,
    owners,
    config,
    httpAuth,
    permissions,
    runningRevision,
  } = options;
  const allIds = [...owners.headless.keys()];
  const accounts = new Map<string, { sections: string[]; edit: boolean }>();
  for (const entry of config.getOptionalConfigArray(
    'ansible.portal.settings.cli.serviceAccounts',
  ) ?? []) {
    const subject = entry.getString('subject');
    const sections = entry.getStringArray('sections');
    if (
      !subject.startsWith('external:') ||
      accounts.has(subject) ||
      !sections.length ||
      sections.some(id => !/^[a-z0-9][a-z0-9._-]*$/i.test(id))
    ) {
      throw new Error('Invalid Portal settings service account declaration.');
    }
    accounts.set(subject, {
      sections,
      edit: entry.getOptionalBoolean('edit') === true,
    });
  }

  function read(binding: Binding, document: Snapshot['document']) {
    const state = binding.read({
      document,
      effective: owners.effective,
      field: owners.field,
    });
    const saved = document.setupContributions?.[binding.settings.id];
    const incompatible =
      saved &&
      saved.version !== owners.sections.get(binding.settings.id)?.version;
    return portable(binding, state, Boolean(incompatible));
  }

  function portable(
    binding: Binding,
    state: Pick<AdminSettingsState, 'values' | 'fields'>,
    incompatible = false,
  ) {
    const contract = binding.headless!;
    const input = contract.readValues?.(state.values) ?? state.values;
    const schema = binding.settings.schema.properties as Record<
      string,
      SetupSettingField
    >;
    const values: Values = {};
    const fields: typeof state.fields = {};
    for (const name of contract.fields) {
      const field = state.fields[name];
      if (field)
        fields[name] = {
          source: field.source,
          locked: field.locked || incompatible,
        };
      const value = portableValue(schema[name], input[name]);
      if (value !== undefined) values[name] = value;
    }
    for (const name of contract.secretFields ?? []) {
      const field = state.fields[name];
      if (field)
        fields[name] = {
          source: field.source,
          locked: field.locked,
          secretPresent: field.secretPresent === true,
        };
    }
    return { values, fields };
  }

  function bindingFor(id: string) {
    const binding = owners.headless.get(id);
    if (!binding)
      throw new InvalidSetupSettings(
        'A requested settings section is unavailable.',
      );
    return binding;
  }

  router.post(
    '/configuration/v1/:action',
    express.json({ limit: '128kb' }),
    async (request, response) => {
      response.set('Cache-Control', 'no-store');
      const action = request.params.action;
      const writing = ['plan', 'apply', 'clear'].includes(action);
      if (!writing && !['status', 'inspect', 'export'].includes(action)) {
        response.sendStatus(404);
        return;
      }
      const credentials = await httpAuth.credentials(
        request as unknown as Parameters<typeof httpAuth.credentials>[0],
        { allow: ['user', 'service'] },
      );
      const principal = credentials.principal;
      const required = [
        portalSettingsReadPermission,
        ...(writing ? [portalSettingsUpdatePermission] : []),
      ];
      let allowed: string[];
      let actor: string;
      if (principal.type === 'service') {
        actor = principal.subject;
        const account = accounts.get(actor);
        const restriction = principal.accessRestrictions;
        const permitted = restriction?.permissionNames ?? [];
        const actions = restriction?.permissionAttributes?.action;
        if (
          !account ||
          (writing && !account.edit) ||
          required.some(
            permission =>
              !permitted.includes(permission.name) ||
              (actions &&
                !actions.some(
                  allowedAction =>
                    allowedAction === permission.attributes.action,
                )),
          )
        ) {
          response.sendStatus(403);
          return;
        }
        allowed = account.sections.filter(id => owners.headless.has(id));
      } else {
        actor = principal.userEntityRef;
        const decisions = await permissions.authorize(
          required.map(permission => ({ permission })),
          { credentials },
        );
        if (
          decisions.length !== required.length ||
          decisions.some(decision => decision.result !== AuthorizeResult.ALLOW)
        ) {
          response.sendStatus(403);
          return;
        }
        allowed = allIds;
      }

      const body = record(request.body ?? {});
      if (!writing) {
        keysOnly(body, action === 'status' ? [] : ['sections']);
        const ids =
          body.sections === undefined ? allowed : strings(body.sections);
        if (
          principal.type === 'service' &&
          ids.some(id => !allowed.includes(id))
        ) {
          response.sendStatus(403);
          return;
        }
        const snapshot = await changes.load();
        if (action === 'status') {
          const restart = rolloutRestart(snapshot.rollout) ?? snapshot.restart;
          const handoff =
            snapshot.rollout?.requires_sign_in &&
            snapshot.rollout?.state !== 'rolled-back';
          const signInReady =
            handoff && runningRevision === snapshot.rollout?.candidate
              ? await options.readSignInReady?.()
              : undefined;
          response.json({
            selectedRevision: snapshot.state.selected_revision,
            runningRevision: runningRevision ?? null,
            pendingRestart:
              snapshot.state.selected_revision !== (runningRevision ?? null),
            ...(restart && {
              restart: {
                revision: restart.revision,
                state: restart.state,
              },
            }),
            ...(snapshot.rollout?.candidate && {
              requiresSignIn: !!handoff && signInReady !== true,
            }),
          });
          return;
        }
        const sections: Values = {};
        const sectionVersions: Record<string, number> = {};
        for (const id of ids) {
          const binding = bindingFor(id);
          const runtime = binding.live ? await live.load(binding) : undefined;
          const state = runtime
            ? portable(binding, live.state(binding, runtime))
            : read(binding, snapshot.document);
          if (action === 'inspect') {
            sections[id] = { ...state, ...(runtime && { live: runtime.live }) };
          } else {
            const values = Object.fromEntries(
              Object.entries(state.values).filter(
                ([name]) =>
                  state.fields[name]?.source === 'database' &&
                  !state.fields[name].locked,
              ),
            );
            if (!Object.keys(values).length) continue;
            sections[id] = values;
            sectionVersions[id] = binding.headless?.version ?? 1;
          }
        }
        response.json(
          action === 'export'
            ? { version: 1, sections, sectionVersions }
            : { sections },
        );
        return;
      }

      keysOnly(
        body,
        action === 'clear'
          ? ['sections', 'expectedRevision', 'restartConfirmed']
          : ['manifest', 'secrets', 'expectedRevision', 'restartConfirmed'],
      );
      if (
        body.restartConfirmed !== undefined &&
        typeof body.restartConfirmed !== 'boolean'
      ) {
        throw new InvalidSetupSettings('Restart confirmation must be boolean.');
      }
      const input =
        action === 'clear'
          ? { sections: record(body.sections), versions: {} as Values }
          : manifest(body.manifest);
      const secrets = record(body.secrets ?? {});
      const ids = Array.from(
        new Set([...Object.keys(input.sections), ...Object.keys(secrets)]),
      );
      // Authenticate permissions before reading owner-specific data or validating its values.
      if (
        principal.type === 'service' &&
        ids.some(id => !allowed.includes(id))
      ) {
        response.sendStatus(403);
        return;
      }
      const bindings = ids.map(bindingFor);
      const runtimeBinding = bindings.find(binding => binding.live);
      if (runtimeBinding) {
        if (ids.length !== 1)
          throw new InvalidSetupSettings(
            'Apply each live settings section separately from other sections.',
          );
        if (Object.keys(secrets).length)
          throw new InvalidSetupSettings(
            'This live section accepts portable settings only.',
          );
        const id = ids[0];
        const contract = runtimeBinding.headless!;
        if ((input.versions[id] ?? 1) !== (contract.version ?? 1))
          throw new InvalidSetupSettings('Unsupported owner settings version.');
        const clear =
          action === 'clear' ? strings(input.sections[id]) : undefined;
        const patch = clear === undefined ? record(input.sections[id]) : {};
        keysOnly(patch, [...contract.fields]);
        if (action !== 'plan' && typeof body.expectedRevision !== 'string')
          throw new SettingsConflict(
            'Obtain a live settings plan before saving.',
          );
        const snapshot = await live.load(runtimeBinding);
        const current = portable(
          runtimeBinding,
          live.state(runtimeBinding, snapshot),
        );
        const effective = Object.fromEntries(
          Object.entries(patch).filter(([name, value]) => {
            if (!current.fields[name] || current.fields[name].locked)
              throw new InvalidSetupSettings(
                'One or more submitted settings are locked.',
              );
            return !isDeepStrictEqual(current.values[name], value);
          }),
        );
        const prepared = await live.prepare(
          runtimeBinding,
          snapshot,
          effective,
          body.expectedRevision,
          clear,
        );
        if (action === 'plan') {
          const after = portable(
            runtimeBinding,
            live.state(runtimeBinding, {
              ...snapshot,
              values: prepared.values,
            }),
          );
          response.json({
            expectedRevision: prepared.revision,
            mode: prepared.mode,
            changes: prepared.changed
              ? [
                  {
                    section: id,
                    fields: Object.fromEntries(
                      Object.keys(effective).map(name => [
                        name,
                        {
                          before: current.values[name],
                          after: after.values[name],
                        },
                      ]),
                    ),
                  },
                ]
              : [],
          });
          return;
        }
        response.json({
          ...(await live.save(
            runtimeBinding,
            snapshot,
            prepared,
            actor,
            body.restartConfirmed === true,
          )),
          mode: prepared.mode,
        });
        return;
      }
      const snapshot = await changes.load();
      const expectedRevision = snapshot.state.selected_revision;
      if (
        (action !== 'plan' || body.expectedRevision !== undefined) &&
        body.expectedRevision !== expectedRevision
      ) {
        throw new SettingsConflict(
          'Settings changed. Obtain a new plan before saving.',
        );
      }

      const edits = ids.flatMap<AdminChange>(id => {
        const binding = bindingFor(id);
        const contract = binding.headless!;
        if (action === 'clear')
          return [{ binding, clear: strings(input.sections[id]) }];
        if ((input.versions[id] ?? 1) !== (contract.version ?? 1)) {
          throw new InvalidSetupSettings('Unsupported owner settings version.');
        }
        const patch = record(
          Object.hasOwn(input.sections, id) ? input.sections[id] : {},
        );
        const credentialsPatch = record(
          Object.hasOwn(secrets, id) ? secrets[id] : {},
        );
        keysOnly(patch, [...contract.fields]);
        keysOnly(credentialsPatch, [...(contract.secretFields ?? [])]);
        if (
          Object.values(credentialsPatch).some(
            value => typeof value !== 'string',
          )
        ) {
          throw new InvalidSetupSettings('Credentials must be strings.');
        }
        const suppliedSecrets = Object.fromEntries(
          Object.entries(credentialsPatch).filter(([, value]) =>
            (value as string).trim(),
          ),
        );
        const current = read(binding, snapshot.document);
        for (const name of [
          ...Object.keys(patch),
          ...Object.keys(suppliedSecrets),
        ]) {
          if (!current.fields[name] || current.fields[name].locked) {
            throw new InvalidSetupSettings(
              `One or more submitted settings in ${id} are locked.`,
            );
          }
        }
        const effectiveChanges = Object.fromEntries(
          Object.entries(patch).filter(
            ([name, value]) => !isDeepStrictEqual(value, current.values[name]),
          ),
        );
        Object.assign(effectiveChanges, suppliedSecrets);
        return Object.keys(effectiveChanges).length
          ? [{ binding, patch: effectiveChanges }]
          : [];
      });
      const prepared = await changes.prepare(snapshot, edits);
      if (action === 'plan') {
        response.json({
          expectedRevision,
          ...prepared.apply,
          requiresSignIn: prepared.requiresSignIn,
          changes: prepared.changed.map(({ binding, patch }) => {
            const before = read(binding, snapshot.document);
            const after = read(binding, prepared.candidate);
            return {
              section: binding.settings.id,
              fields: Object.fromEntries(
                Object.keys(patch ?? {}).map(name => [
                  name,
                  binding.headless?.secretFields?.includes(name)
                    ? { credential: true }
                    : {
                        before: before.values[name],
                        after: after.values[name],
                      },
                ]),
              ),
            };
          }),
        });
        return;
      }
      const saved = await changes.save(
        snapshot,
        prepared,
        body.restartConfirmed === true,
        actor,
        `configuration.${action}`,
      );
      response.json({
        ...saved,
        mode: prepared.apply.mode,
        requiresSignIn: prepared.requiresSignIn,
      });
    },
  );
}
