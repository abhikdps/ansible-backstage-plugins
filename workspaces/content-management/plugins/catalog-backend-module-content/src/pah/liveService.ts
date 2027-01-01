import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  DatabaseService,
  LoggerService,
  SchedulerService,
  RootLifecycleService,
} from '@backstage/backend-plugin-api';
import { stringifyEntityRef, type Entity } from '@backstage/catalog-model';
import type { Config } from '@backstage/config';
import { ConflictError, InputError } from '@backstage/errors';
import { CronTime } from 'cron';
import type { EntityProviderConnection } from '@backstage/plugin-catalog-node';
import type { LiveSettingsSnapshot, Values } from '@ansible/portal-plugin-node';
import type { ContentPahCollectionProvider } from '../contentProviderContracts';
import {
  fetchPahCollectionEntities,
  pahProviderName,
} from './collectionEntities';
import { PAHClient, type PAHService } from './PAHClient';
import { createPahLivePolicy, readPahOperatorConfig } from './livePolicy';
import {
  createPahLiveStore,
  type PahLiveState,
  type PahSchedule,
  type PahSyncRow,
} from './liveStore';

function initialRow(schedule: PahSchedule): PahSyncRow {
  return {
    schedule,
    due: Date.now() + schedule.delay,
    outcome: 'pending',
    count: 0,
    delta: 0,
  };
}

function nextDue(schedule: PahSchedule, now: number) {
  if (schedule.cron) return new CronTime(schedule.cron).sendAt().toMillis();
  return schedule.interval === null ? null : now + schedule.interval;
}

function snapshot(state: PahLiveState): LiveSettingsSnapshot {
  const queued = state.applying ? 'applying' : 'saved';
  const activation = state.desired === state.active ? 'active' : queued;
  return {
    values: state.values,
    live: {
      desiredVersion: state.desired,
      activeVersion: state.active,
      state: state.failure ? 'failed' : activation,
      sync: Object.entries(state.rows).map(([id, row]) => ({
        id,
        outcome: row.lease ? 'syncing' : row.outcome,
        finishedAt: row.finishedAt ?? row.failedAt,
      })),
    },
  };
}

export async function createLivePah(options: {
  config: Config;
  database: DatabaseService;
  logger: LoggerService;
  scheduler: SchedulerService;
  lifecycle: RootLifecycleService;
  operator?: Config;
  client?: PAHService;
}) {
  const { config, logger, scheduler } = options;
  const operator = options.operator ?? (await readPahOperatorConfig());
  const policy = createPahLivePolicy(config, operator);
  const seed = policy.resolve(policy.seed);
  const db = await options.database.getClient();
  const store = await createPahLiveStore(db, () => {
    const revision = randomUUID();
    return {
      desired: revision,
      active: revision,
      values: policy.seed,
      actor: 'migration',
      failure: false,
      legacy: [...seed.repositories.keys()],
      environment: seed.environment,
      rows: Object.fromEntries(
        [...seed.repositories].map(([name, schedule]) => [
          name,
          initialRow(schedule),
        ]),
      ),
    };
  });
  const initial = await store.read();
  const { environment, legacy } = initial;
  const legacyNames = new Set(legacy);
  const aggregateId = `LivePAHCollectionProvider:${environment}`;
  const preserveOrphans =
    config.getOptionalString('catalog.orphanProviderStrategy') === 'keep';
  const client =
    options.client ?? new PAHClient({ rootConfig: config, logger });
  const baseUrl = config.getOptionalString('ansible.rhaap.baseUrl') ?? '';
  const connections = new Map<string, EntityProviderConnection>();
  const background = new Set<Promise<void>>();
  const shutdown = new AbortController();
  let cached = initial;
  const rowFor = (state: PahLiveState, name: string) =>
    Object.hasOwn(state.rows, name) ? state.rows[name] : undefined;

  function desiredRepositories(values: Values) {
    const proposed = policy.resolve(values);
    if (proposed.environment !== environment)
      throw new InputError(
        'The active PAH provider environment changed. Review the deployment policy.',
      );
    return proposed.repositories;
  }

  // Migrated sources retain the names Backstage already associates with their
  // catalog entities. New sources share one provider registered at startup.
  const entityProviders = [
    ...legacy.map(name => pahProviderName(environment, name)),
    aggregateId,
  ].map(id => ({
    getProviderName: () => id,
    async connect(connection: EntityProviderConnection) {
      connections.set(id, connection);
    },
  }));

  async function publish(id: string, entities: Entity[], locationKey = id) {
    const connection = connections.get(id);
    if (!connection)
      throw new Error('The PAH catalog provider is not connected.');
    await connection.applyMutation({
      type: 'full',
      entities: entities.map(entity => ({ entity, locationKey })),
    });
  }

  async function publishAggregate(state: PahLiveState) {
    const entities = new Map<string, { entity: Entity; locationKey: string }>();
    for (const [name, row] of [
      ...Object.entries(state.rows),
      ...Object.entries(state.retained ?? {}),
    ]) {
      if (legacyNames.has(name)) continue;
      for (const entity of row.entities ?? []) {
        const ref = stringifyEntityRef(entity);
        if (!entities.has(ref)) {
          entities.set(ref, {
            entity,
            locationKey: pahProviderName(environment, name),
          });
        }
      }
    }
    const connection = connections.get(aggregateId);
    if (!connection)
      throw new Error('The live PAH catalog provider is not connected.');
    await connection.applyMutation({
      type: 'full',
      entities: [...entities.values()],
    });
  }

  async function reconcile(
    state: PahLiveState,
    desired: Map<string, PahSchedule>,
  ) {
    const retired = Object.keys(state.rows).filter(name => !desired.has(name));
    for (const name of retired) {
      if (preserveOrphans) {
        state.retained ??= {};
        state.retained[name] = state.rows[name];
      } else if (legacyNames.has(name)) {
        await publish(pahProviderName(environment, name), []);
      }
      delete state.rows[name];
    }
    const pruned = preserveOrphans ? [] : Object.keys(state.retained ?? {});
    for (const name of pruned) {
      if (legacyNames.has(name) && !desired.has(name)) {
        await publish(pahProviderName(environment, name), []);
      }
      delete state.retained?.[name];
    }
    if (retired.length || pruned.length) {
      for (const [name, row] of Object.entries(state.rows)) {
        if (legacyNames.has(name) && row.entities) {
          await publish(pahProviderName(environment, name), row.entities);
        }
      }
      await publishAggregate(state);
    }
    for (const [name, schedule] of desired) {
      const previous = rowFor(state, name);
      if (!previous) {
        state.rows[name] = {
          ...initialRow(schedule),
          entities: state.retained?.[name]?.entities,
        };
        delete state.retained?.[name];
      } else if (!isDeepStrictEqual(previous.schedule, schedule)) {
        previous.schedule = schedule;
        previous.due = nextDue(schedule, Date.now());
      }
    }
    state.failure = false;
    state.applying = false;
    state.active = state.desired;
  }

  async function run(name: string, token: string, timeout: number) {
    let entities: Entity[] | undefined;
    const signal = AbortSignal.any([
      shutdown.signal,
      AbortSignal.timeout(Math.min(timeout, 2147483647)),
    ]);
    try {
      entities = await fetchPahCollectionEntities(
        client,
        baseUrl,
        environment,
        name,
        signal,
      );
      signal.throwIfAborted();
    } catch {
      entities = undefined;
    }
    try {
      await store.change(async state => {
        const row = rowFor(state, name);
        if (
          shutdown.signal.aborted ||
          !row ||
          row.lease?.token !== token ||
          row.lease.expires <= Date.now() ||
          !desiredRepositories(state.values).has(name)
        )
          return;
        delete row.lease;
        if (!entities) {
          row.outcome = 'failure';
          row.failedAt = new Date().toISOString();
          return;
        }
        row.entities = entities;
        if (legacyNames.has(name))
          await publish(pahProviderName(environment, name), entities);
        else await publishAggregate(state);
        row.delta = entities.length - row.count;
        row.count = entities.length;
        row.outcome = 'success';
        row.finishedAt = new Date().toISOString();
      });
    } catch {
      logger.warn(
        'A live PAH sync could not publish. The claim will be retried.',
      );
      await store
        .change(state => {
          const row = rowFor(state, name);
          if (row?.lease?.token !== token) return;
          delete row.lease;
          row.due = Date.now() + 5000;
          row.outcome = 'failure';
          row.failedAt = new Date().toISOString();
        })
        .catch(() => undefined);
    }
  }

  async function tick() {
    if (shutdown.signal.aborted || connections.size !== entityProviders.length)
      return;
    const available = Math.max(0, 4 - background.size);
    await store.change(state => {
      if (state.active !== state.desired && !state.applying) {
        state.applying = true;
        state.failure = false;
      }
    });
    const claims = await store.change(async state => {
      const desired = desiredRepositories(state.values);
      if (
        state.active !== state.desired ||
        (!preserveOrphans && Object.keys(state.retained ?? {}).length > 0) ||
        !isDeepStrictEqual(
          new Map(
            Object.entries(state.rows).map(([name, row]) => [
              name,
              row.schedule,
            ]),
          ),
          desired,
        )
      ) {
        try {
          // Keep the last active snapshot if catalog cleanup fails. Publication is
          // idempotent, so retrying the same cleanup after an interruption is safe.
          const next = structuredClone(state);
          await reconcile(next, desired);
          Object.assign(state, next);
        } catch {
          state.failure = true;
          state.applying = false;
          logger.warn(
            'Live PAH settings could not finish catalog reconciliation.',
          );
          return [];
        }
      }
      const now = Date.now();
      return Object.entries(state.rows)
        .filter(([, row]) =>
          row.lease
            ? row.lease.expires <= now
            : row.due !== null && row.due <= now,
        )
        .slice(0, available)
        .map(([name, row]) => {
          const token = randomUUID();
          const { timeout } = row.schedule;
          row.lease = { token, expires: now + timeout + 5000 };
          row.due = nextDue(row.schedule, now);
          return { name, token, timeout };
        });
    });
    cached = await store.read();
    for (const { name, token, timeout } of claims) {
      const task = run(name, token, timeout);
      background.add(task);
      void task.finally(() => background.delete(task));
    }
  }

  await scheduler.scheduleTask({
    id: 'ansible-live-pah-reconcile',
    scope: 'global',
    frequency: { seconds: 1 },
    timeout: { minutes: 2 },
    fn: tick,
  });
  options.lifecycle.addBeforeShutdownHook(async () => {
    shutdown.abort();
    await Promise.allSettled(background);
  });

  return {
    entityProviders,
    async read() {
      return snapshot(await store.read());
    },
    async save(expected: string, values: Values, actor: string) {
      const desired = desiredRepositories(values);
      return store.change(state => {
        if (state.desired !== expected)
          throw new ConflictError('Stale PAH settings.');
        if (!isDeepStrictEqual(state.values, values)) {
          for (const [name, row] of Object.entries(state.rows)) {
            if (!desired.has(name)) delete row.lease;
          }
          state.values = values;
          state.desired = randomUUID();
          state.actor = actor;
          state.failure = false;
          state.applying = false;
        }
        return snapshot(state);
      });
    },
    async providers() {
      return providersFor(await store.read());
    },
    cachedProviders() {
      return providersFor(cached);
    },
  };

  function providersFor(state: PahLiveState): ContentPahCollectionProvider[] {
    const desired = desiredRepositories(state.values);
    return Object.entries(state.rows)
      .filter(([name]) => desired.has(name))
      .map(([name, row]) => ({
        getProviderName: () => pahProviderName(environment, name),
        connect: async () => {},
        getSourceId: () => `${environment}:pah:${name}`,
        getPahRepositoryName: () => name,
        isEnabled: () => true,
        getIsSyncing: () => Boolean(row.lease),
        getLastSyncTime: () => row.finishedAt ?? null,
        getLastFailedSyncTime: () => row.failedAt ?? null,
        getLastSyncStatus: () =>
          row.outcome === 'pending' ? null : row.outcome,
        getCurrentCollectionsCount: () => row.count,
        getCollectionsDelta: () => row.delta,
        getTaskId: () => undefined,
        async triggerLiveSync() {
          await store.change(current => {
            const active = rowFor(current, name);
            if (!active || !desiredRepositories(current.values).has(name))
              throw new InputError('The PAH repository is no longer active.');
            if (active.lease)
              throw new ConflictError('PAH sync already in progress.');
            active.due = Date.now();
          });
        },
      }));
  }
}
