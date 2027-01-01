import { isDeepStrictEqual } from 'node:util';
import type {
  AuthService,
  DiscoveryService,
} from '@backstage/backend-plugin-api';
import {
  InvalidSetupSettings,
  type LiveSettingsBinding,
  type LiveSettingsSnapshot,
  type Values,
} from '@ansible/portal-plugin-node';
import type { settingsOwners } from './owners';
import { SettingsConflict } from './store';

type Owners = ReturnType<typeof settingsOwners>;
type Binding = NonNullable<ReturnType<Owners['admin']['get']>>;

export function createLiveChanges({
  auth,
  discovery,
  owners,
}: {
  auth: AuthService;
  discovery: DiscoveryService;
  owners: ReturnType<typeof settingsOwners>;
}) {
  async function request(target: LiveSettingsBinding, body?: Values) {
    if (
      !/^[a-z0-9-]+$/.test(target.pluginId) ||
      !/^\/[a-z0-9/-]+$/.test(target.path)
    ) {
      throw new Error('Invalid live settings registration.');
    }
    const { token } = await auth.getPluginRequestToken({
      onBehalfOf: await auth.getOwnServiceCredentials(),
      targetPluginId: target.pluginId,
    });
    const endpoint = await discovery.getBaseUrl(target.pluginId);
    const response = await fetch(endpoint + target.path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body && { 'Content-Type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 409)
        throw new SettingsConflict(
          'Live settings changed. Reload before saving.',
        );
      if (response.status === 400)
        throw new InvalidSetupSettings(
          'The owner could not apply these live settings.',
        );
      throw new Error('Live settings are unavailable.');
    }
    return (await response.json()) as LiveSettingsSnapshot;
  }

  function state(binding: Binding, data: LiveSettingsSnapshot) {
    return {
      ...binding.read({
        document: binding.live!.readDocument(data.values),
        effective: owners.effective,
        field: owners.field,
      }),
      live: data.live,
    };
  }

  async function load(binding: Binding) {
    return request(binding.live!);
  }

  async function prepare(
    binding: Binding,
    snapshot: LiveSettingsSnapshot,
    patch: Values,
    expected?: unknown,
    clear?: readonly string[],
  ) {
    const revision = snapshot.live.desiredVersion;
    if (expected !== undefined && expected !== revision)
      throw new SettingsConflict(
        'Live settings changed. Reload before saving.',
      );
    const document = binding.live!.readDocument(snapshot.values);
    let candidate = document;
    if (clear?.length) candidate = owners.clearAdmin(binding, document, clear);
    else if (Object.keys(patch).length)
      candidate = owners.updateAdmin(binding, document, patch);
    const values = binding.live!.writeDocument(candidate);
    const changed = !isDeepStrictEqual(
      binding.live!.writeDocument(document),
      values,
    );
    if (changed) {
      await binding.validateChange?.(
        { document, effective: owners.effective, field: owners.field },
        candidate,
        patch,
      );
    }
    return {
      revision,
      values,
      changed,
      mode: changed ? ('live' as const) : ('none' as const),
    };
  }

  async function save(
    binding: Binding,
    snapshot: LiveSettingsSnapshot,
    prepared: Awaited<ReturnType<typeof prepare>>,
    actor: string,
    restartConfirmed: boolean,
  ) {
    if (restartConfirmed)
      throw new InvalidSetupSettings(
        'This settings change applies without a restart.',
      );
    const result = prepared.changed
      ? await request(binding.live!, {
          expectedVersion: prepared.revision,
          values: prepared.values,
          actor,
        })
      : snapshot;
    return {
      revision: result.live.desiredVersion,
      pendingRestart: false,
      live: result.live,
    };
  }

  return { load, state, prepare, save };
}
