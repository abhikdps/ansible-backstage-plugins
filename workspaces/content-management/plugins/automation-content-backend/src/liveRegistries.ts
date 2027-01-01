import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  DatabaseService,
  HttpAuthService,
  SchedulerService,
} from '@backstage/backend-plugin-api';
import type { Config } from '@backstage/config';
import { ConflictError, InputError } from '@backstage/errors';
import express from 'express';
import {
  createLiveStore,
  liveSyncSnapshot,
  readLiveOperatorConfig,
  toLiveSchedule,
  nextLiveDue,
  type LiveSyncRow,
  type LiveSyncState,
} from '@ansible/backstage-plugin-catalog-backend-module-content/liveSync';
import {
  createOciPolicy,
  liveOciCatalogPath,
  liveOciPath,
} from '@ansible/backstage-plugin-catalog-backend-module-content/ociSettings';
import { readRegistryConfigs } from '@ansible/plugin-catalog-backend-module-automation-content';
import {
  createLiveSettingsRouter,
  InvalidSetupSettings,
  type Values,
} from '@ansible/portal-plugin-node';
import { ociDiscoverySetupSettings } from '@ansible/automation-content-common/setupSettings';
import { matchesSetupSchema } from '@ansible/portal-plugin-node';
import {
  RegistryWriterBusy,
  type ContentStore,
  type TagChange,
} from './ContentStore';

export async function createLiveRegistries(options: {
  config: Config;
  database: DatabaseService;
  scheduler: SchedulerService;
  httpAuth: HttpAuthService;
  inventory: ContentStore;
  observe: (
    registry: string,
    ok: boolean,
    changes: readonly TagChange[],
  ) => Promise<void>;
}) {
  const { config, database, scheduler, httpAuth, inventory, observe } = options;
  const operator = await readLiveOperatorConfig();
  const policy = createOciPolicy(config, operator);
  let previousValues: Values | undefined;
  let previousPolicy: ReturnType<typeof readPolicy>;
  function resolve(values: Values) {
    if (!isDeepStrictEqual(previousValues, values)) {
      previousPolicy = readPolicy(values);
      previousValues = values;
    }
    return previousPolicy;
  }
  function readPolicy(values: Values) {
    return new Map(
      readRegistryConfigs(policy.project(values)).map(entry => {
        const { connection, schedule, owner, system, repositoryTags } = entry;
        const { auth: _auth, ca: _ca, ...source } = connection;
        return [
          connection.name,
          {
            entry,
            schedule: toLiveSchedule('OCI', schedule),
            fingerprint: JSON.stringify([
              source,
              owner,
              system,
              [...repositoryTags],
            ]),
          },
        ] as const;
      }),
    );
  }
  function newRow(plan: {
    schedule: LiveSyncRow['schedule'];
    fingerprint: string;
  }): LiveSyncRow {
    return {
      schedule: plan.schedule,
      fingerprint: plan.fingerprint,
      due: Date.now(),
      count: 0,
      delta: 0,
      outcome: 'pending',
    };
  }
  const seed = resolve(policy.seed);
  const store = await createLiveStore(
    await database.getClient(),
    'oci',
    () => ({
      desired: randomUUID(),
      active: '',
      values: policy.seed,
      actor: 'migration',
      environment: 'default',
      legacy: [...seed.keys()],
      failure: false,
      rows: Object.fromEntries(
        [...seed].map(([name, plan]) => [name, newRow(plan)]),
      ),
    }),
  );

  const getRow = (state: Pick<LiveSyncState, 'rows'>, name: string) =>
    Object.hasOwn(state.rows, name) ? state.rows[name] : undefined;

  function updatePolicy(
    state: LiveSyncState,
    values: Values,
    proposed: ReturnType<typeof resolve>,
    actor: string,
  ) {
    state.rows = Object.fromEntries(
      [...proposed].map(([name, plan]) => {
        const row = getRow(state, name);
        if (!row || row.fingerprint !== plan.fingerprint)
          return [name, newRow(plan)];
        let due = row.due;
        if (row.outcome === 'pending') due = Date.now();
        else if (!isDeepStrictEqual(row.schedule, plan.schedule))
          due = nextLiveDue(plan.schedule, Date.now());
        return [
          name,
          {
            ...row,
            due,
            schedule: plan.schedule,
            lease: undefined,
            writer: undefined,
          },
        ];
      }),
    );
    state.values = values;
    state.desired = randomUUID();
    state.policyOrder = (state.policyOrder ?? 0) + 1;
    state.actor = actor;
  }

  await store.change(state => {
    if (
      state.actor === 'migration' &&
      !Object.keys(state.values).length &&
      Object.keys(policy.seed).length
    ) {
      // An enrollment boot can have an empty store before the first
      // configured startup revision has been applied.
      updatePolicy(state, policy.seed, seed, 'migration');
      return;
    }
    const desired = resolve(state.values);
    if (
      Object.keys(state.rows).length !== desired.size ||
      [...desired].some(([name, plan]) => {
        const row = getRow(state, name);
        return (
          !row ||
          row.fingerprint !== plan.fingerprint ||
          !isDeepStrictEqual(row.schedule, plan.schedule)
        );
      })
    ) {
      updatePolicy(state, state.values, desired, 'deployment');
    }
  });

  function status(state: Awaited<ReturnType<typeof store.read>>) {
    const view = liveSyncSnapshot(state);
    if (state.desired !== state.catalogVersion) {
      view.live.activeVersion = state.catalogVersion ?? '';
      view.live.state =
        state.failure || state.catalogFailureVersion === state.desired
          ? 'failed'
          : 'applying';
    }
    return view;
  }

  let appliedOrder = -1;
  async function applyPolicy() {
    const observed = await store.read();
    const state =
      observed.active === observed.desired
        ? observed
        : await store.withLockedState(async (current, tx) => {
            if (current.active === current.desired) return current;
            const selected = resolve(current.values);
            const removed = (
              await tx('artifacts')
                .distinct('registry')
                .pluck<string[]>('registry')
            ).filter(name => !selected.has(name));
            if (removed.length)
              await tx('artifacts').whereIn('registry', removed).del();
            current.active = current.desired;
            return current;
          });
    if ((state.policyOrder ?? 0) > appliedOrder) {
      inventory.configureRegistries(
        state.desired,
        [...resolve(state.values).values()].map(plan => plan.entry),
      );
      appliedOrder = state.policyOrder ?? 0;
    }
    return state;
  }

  inventory.useLiveWriter({
    acquire(name, version) {
      return store.change(state => {
        const row = getRow(state, name);
        if (!row || state.desired !== version || state.active !== version)
          throw new RegistryWriterBusy();
        const now = Date.now();
        if (row.writer && row.writer.expires > now)
          throw new RegistryWriterBusy();
        const token = randomUUID();
        row.writer = { token, expires: now + row.schedule.timeout + 5000 };
        return token;
      });
    },
    async release(name, token) {
      await store.change(state => {
        const row = getRow(state, name);
        if (row?.writer?.token === token) delete row.writer;
      });
    },
    publish(name, claim, persist) {
      return store.withLockedState(async (state, tx) => {
        const row = getRow(state, name);
        if (
          state.desired !== claim.version ||
          state.active !== claim.version ||
          row?.writer?.token !== claim.token ||
          row.writer.expires <= Date.now()
        )
          throw new ConflictError(
            'The OCI registry policy changed during refresh.',
          );
        // Backstage and this plugin use different Knex type versions.
        return persist(tx as unknown as Parameters<typeof persist>[0]);
      });
    },
  });

  function queue(name?: string) {
    return store.change(state => {
      const names = name === undefined ? Object.keys(state.rows) : [name];
      for (const selected of names) {
        if (!Object.hasOwn(state.rows, selected))
          throw new InputError('The registry is no longer configured.');
        if (
          [state.rows[selected].lease, state.rows[selected].writer].some(
            claim => claim && claim.expires > Date.now(),
          )
        )
          throw new ConflictError('The registry is refreshing.');
      }
      for (const selected of names) state.rows[selected].due = Date.now();
    });
  }

  const router = express.Router();
  router.use(
    createLiveSettingsRouter(
      liveOciPath,
      {
        async read() {
          return status(await store.read());
        },
        async save(expected, values, actor) {
          if (
            !matchesSetupSchema(ociDiscoverySetupSettings.schema, values) ||
            Object.keys(values).some(
              key => !['owner', 'registries'].includes(key),
            )
          )
            throw new InvalidSetupSettings('Invalid OCI registry settings.');
          const proposed = resolve(values);
          return store.change(state => {
            if (state.desired !== expected)
              throw new ConflictError('Stale OCI registry settings.');
            if (isDeepStrictEqual(state.values, values)) return status(state);
            updatePolicy(state, values, proposed, actor);
            return status(state);
          });
        },
      },
      httpAuth,
    ) as unknown as express.RequestHandler,
  );
  router.all(
    liveOciCatalogPath,
    express.json({ limit: '4kb' }),
    (request, response, next) => {
      void handleCatalogRequest(request, response).catch(next);
    },
  );
  async function handleCatalogRequest(
    request: express.Request,
    response: express.Response,
  ) {
    response.set('Cache-Control', 'no-store');
    const credentials = await httpAuth.credentials(
      request as unknown as Parameters<typeof httpAuth.credentials>[0],
      { allow: ['service'] },
    );
    if (credentials.principal.subject !== 'plugin:catalog') {
      response.sendStatus(403);
      return;
    }
    if (request.method === 'GET') {
      const { desired, values } = await store.read();
      response.json({ version: desired, values });
      return;
    }
    if (request.method !== 'POST') {
      response.sendStatus(405);
      return;
    }
    const { version, status: outcome } = request.body ?? {};
    if (
      typeof version !== 'string' ||
      (outcome !== 'active' && outcome !== 'failed')
    ) {
      response.sendStatus(400);
      return;
    }
    const accepted = await store.change(state => {
      if (state.desired !== version) return false;
      if (outcome === 'failed') state.catalogFailureVersion = version;
      else {
        state.catalogVersion = version;
        delete state.catalogFailureVersion;
      }
      return true;
    });
    response.sendStatus(accepted ? 204 : 409);
  }

  await applyPolicy();
  await scheduler.scheduleTask({
    id: 'ansible-live-oci-inventory',
    scope: 'global',
    frequency: { seconds: 2 },
    timeout: { minutes: 30 },
    async fn() {
      const current = await applyPolicy();
      const job = await store.change(state => {
        if (state.desired !== current.desired) return undefined;
        const now = Date.now();
        const candidate = Object.entries(state.rows).find(
          ([, row]) =>
            (!row.writer || row.writer.expires <= now) &&
            (row.lease
              ? row.lease.expires <= now
              : row.due !== null && row.due <= now),
        );
        if (!candidate) return undefined;
        const [name, row] = candidate;
        const token = randomUUID();
        row.lease = { token, expires: now + row.schedule.timeout + 5000 };
        return { name, token, version: state.desired };
      });
      if (!job) return;
      const result = await inventory
        .refreshRegistry(job.name, false)
        .catch(() => undefined);
      await store.change(state => {
        const row = Object.hasOwn(state.rows, job.name)
          ? state.rows[job.name]
          : undefined;
        if (
          state.desired !== job.version ||
          !row ||
          row.lease?.token !== job.token
        )
          return;
        delete row.lease;
        row.outcome = result?.ok ? 'success' : 'failure';
        row.due = nextLiveDue(row.schedule, Date.now());
        if (result?.ok) {
          row.finishedAt = new Date().toISOString();
          row.count = result.discovered;
        } else {
          row.failedAt = new Date().toISOString();
          if (!row.finishedAt && row.due !== null)
            row.due = Math.min(row.due, Date.now() + 30_000);
        }
      });
      await observe(job.name, Boolean(result?.ok), result?.changes ?? []);
    },
  });
  return { router, queue, applyPolicy };
}
