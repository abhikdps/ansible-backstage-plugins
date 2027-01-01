import type {
  AuthService,
  DiscoveryService,
} from '@backstage/backend-plugin-api';
import {
  createLiveCatalogSync,
  readLiveOperatorConfig,
  toLiveSchedule,
  type LiveSyncServices,
} from '@ansible/backstage-plugin-catalog-backend-module-content/liveSync';
import {
  createOciPolicy,
  liveOciCatalogPath,
} from '@ansible/backstage-plugin-catalog-backend-module-content/ociSettings';
import { redactorForConnections } from '@ansible/automation-content-common';
import { defaultContentTypes } from './contentTypes';
import { readRegistryConfigs } from './config';
import { OCIRegistryEntityProvider } from './OCIRegistryEntityProvider';

export async function registerLiveOciCatalog(
  services: LiveSyncServices & {
    auth: AuthService;
    discovery: DiscoveryService;
  },
) {
  const { config, logger, auth, discovery, scheduler } = services;
  const policy = createOciPolicy(config, await readLiveOperatorConfig());
  const contentTypes = defaultContentTypes();
  const runtime = await createLiveCatalogSync({
    ...services,
    kind: 'oci',
    label: 'OCI catalog',
    policy: {
      seed: policy.seed,
      resolve(values) {
        const registries = readRegistryConfigs(policy.project(values));
        return {
          environment: 'default',
          sources: new Map(
            registries.map(entry => {
              const { connection, schedule, owner, system, repositoryTags } =
                entry;
              const { auth: _auth, ca: _ca, ...safeConnection } = connection;
              return [
                connection.name,
                {
                  source: entry,
                  schedule: toLiveSchedule('OCI', schedule),
                  fingerprint: JSON.stringify([
                    safeConnection,
                    owner,
                    system,
                    [...repositoryTags],
                  ]),
                },
              ];
            }),
          ),
        };
      },
    },
    aggregateId: () => 'ansible-live-oci',
    providerName: (_environment, name) => `oci-registry-${name}`,
    sourceId: (_environment, name) => name,
    async fetch(entry, signal) {
      const provider = new OCIRegistryEntityProvider({
        ...entry,
        contentTypes,
        logger,
        redactor: redactorForConnections([entry.connection]),
        signal,
      });
      const { entities, errors } = await provider.discoverSnapshot();
      if (errors.length) throw new Error('OCI catalog scan was incomplete.');
      return entities;
    },
  });
  let acknowledged: string | undefined;
  await scheduler.scheduleTask({
    id: 'ansible-live-oci-policy',
    scope: 'global',
    frequency: { seconds: 2 },
    timeout: { seconds: 15 },
    async fn() {
      try {
        const url = await discovery.getBaseUrl('automation-content');
        const { token } = await auth.getPluginRequestToken({
          onBehalfOf: await auth.getOwnServiceCredentials(),
          targetPluginId: 'automation-content',
        });
        const request = (init?: RequestInit) =>
          fetch(`${url}${liveOciCatalogPath}`, {
            ...init,
            signal: AbortSignal.timeout(5000),
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
          });
        const response = await request();
        if (!response.ok)
          throw new Error('Unable to load the OCI registry policy.');
        const { version, values } = await response.json();
        if (version === acknowledged) return;
        const current = await runtime.read();
        const status = await runtime.save(
          current.live.desiredVersion,
          values,
          'automation-content',
          version,
        );
        const outcome = status.live.state;
        if (outcome !== 'active' && outcome !== 'failed') return;
        const ack = await request({
          method: 'POST',
          body: JSON.stringify({ version, status: outcome }),
        });
        if (ack.ok && outcome === 'active') acknowledged = version;
      } catch {
        logger.warn(
          'The OCI catalog could not reconcile the registry policy. It will retry.',
        );
      }
    },
  });
  return runtime.entityProviders;
}
