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
import {
  createLiveStore,
  type LiveSyncKind,
  type LiveSyncState,
  type LiveSchedule,
  type LiveSyncRow,
} from './store';

export type LiveSyncServices = {
  config: Config;
  database: DatabaseService;
  logger: LoggerService;
  scheduler: SchedulerService;
  lifecycle: RootLifecycleService;
};

export type LiveSource<T> = {
  source: T;
  schedule: LiveSchedule;
  fingerprint?: string;
};
type LivePolicy<T> = {
  seed: Values;
  resolve(values: Values): {
    environment: string;
    sources: Map<string, LiveSource<T>>;
  };
};

function initialRow<T>({ schedule, fingerprint }: LiveSource<T>): LiveSyncRow {
  return {
    schedule,
    fingerprint,
    due: Date.now() + schedule.delay,
    outcome: 'pending',
    count: 0,
    delta: 0,
  };
}

export function nextLiveDue(schedule: LiveSchedule, now: number) {
  if (schedule.cron) return new CronTime(schedule.cron).sendAt().toMillis();
  return schedule.interval === null ? null : now + schedule.interval;
}

export function liveSyncSnapshot(state: LiveSyncState): LiveSettingsSnapshot {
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
        finishedAt: row.outcome === 'failure' ? row.failedAt : row.finishedAt,
      })),
    },
  };
}

export async function createLiveCatalogSync<T>(
  options: LiveSyncServices & {
    kind: LiveSyncKind;
    label: string;
    policy: LivePolicy<T>;
    aggregateId: (environment: string) => string;
    providerName: (environment: string, id: string) => string;
    sourceId: (environment: string, id: string) => string;
    fetch(source: T, signal: AbortSignal): Promise<Entity[]>;
    count?: (entities: Entity[]) => number;
  },
) {
  const { config, logger, scheduler, kind, label, policy } = options;
  const seed = policy.resolve(policy.seed);
  const db = await options.database.getClient();
  const store = await createLiveStore(db, kind, () => {
    const revision = randomUUID();
    return {
      desired: revision,
      active: revision,
      values: policy.seed,
      actor: 'migration',
      failure: false,
      legacy: [...seed.sources.keys()],
      environment: seed.environment,
      rows: Object.fromEntries(
        [...seed.sources].map(([name, schedule]) => [
          name,
          initialRow(schedule),
        ]),
      ),
    };
  });
  const initial = await store.read();
  const { environment, legacy } = initial;
  const legacyNames = new Set(legacy);
  const aggregateId = options.aggregateId(environment);
  const preserveOrphans =
    config.getOptionalString('catalog.orphanProviderStrategy') === 'keep';
  const connections = new Map<string, EntityProviderConnection>();
  const background = new Set<Promise<void>>();
  const shutdown = new AbortController();
  let cached = initial;
  const rowFor = (state: LiveSyncState, name: string) =>
    Object.hasOwn(state.rows, name) ? state.rows[name] : undefined;

  function desiredSources(values: Values) {
    const proposed = policy.resolve(values);
    if (proposed.environment !== environment)
      throw new InputError(
        `The active ${label} provider environment changed. Review the deployment policy.`,
      );
    return proposed.sources;
  }

  // Migrated sources retain the names Backstage already associates with their
  // catalog entities. New sources share one provider registered at startup.
  const entityProviders = [
    ...legacy.map(name => options.providerName(environment, name)),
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
      throw new Error(`The ${label} catalog provider is not connected.`);
    await connection.applyMutation({
      type: 'full',
      entities: entities.map(entity => ({ entity, locationKey })),
    });
  }

  async function publishAggregate(state: LiveSyncState) {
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
            locationKey: options.providerName(environment, name),
          });
        }
      }
    }
    const connection = connections.get(aggregateId);
    if (!connection)
      throw new Error(`The live ${label} catalog provider is not connected.`);
    await connection.applyMutation({
      type: 'full',
      entities: [...entities.values()],
    });
  }

  async function reconcile(
    state: LiveSyncState,
    desired: Map<string, LiveSource<T>>,
  ) {
    const retired = Object.keys(state.rows).filter(name => !desired.has(name));
    for (const name of retired) {
      if (preserveOrphans) {
        state.retained ??= {};
        state.retained[name] = state.rows[name];
      } else if (legacyNames.has(name)) {
        await publish(options.providerName(environment, name), []);
      }
      delete state.rows[name];
    }
    const pruned = preserveOrphans ? [] : Object.keys(state.retained ?? {});
    for (const name of pruned) {
      if (legacyNames.has(name) && !desired.has(name)) {
        await publish(options.providerName(environment, name), []);
      }
      delete state.retained?.[name];
    }
    if (retired.length || pruned.length) {
      for (const [name, row] of Object.entries(state.rows)) {
        if (legacyNames.has(name) && row.entities) {
          await publish(options.providerName(environment, name), row.entities);
        }
      }
      await publishAggregate(state);
    }
    for (const [name, source] of desired) {
      const { schedule, fingerprint } = source;
      const previous = rowFor(state, name);
      if (!previous) {
        state.rows[name] = {
          ...initialRow(source),
          due: Date.now(),
          entities: state.retained?.[name]?.entities,
        };
        delete state.retained?.[name];
      } else if (previous.fingerprint !== fingerprint) {
        previous.fingerprint = fingerprint;
        previous.schedule = schedule;
        previous.due = Date.now();
        delete previous.lease;
      } else if (!isDeepStrictEqual(previous.schedule, schedule)) {
        previous.schedule = schedule;
        if (previous.outcome !== 'pending' && !previous.lease) {
          previous.due = nextLiveDue(schedule, Date.now());
        }
      }
    }
    state.failure = false;
    state.applying = false;
    state.active = state.desired;
  }

  async function run(name: string, token: string, plan: LiveSource<T>) {
    let entities: Entity[] | undefined;
    const signal = AbortSignal.any([
      shutdown.signal,
      AbortSignal.timeout(Math.min(plan.schedule.timeout, 2147483647)),
    ]);
    try {
      entities = await options.fetch(plan.source, signal);
      signal.throwIfAborted();
    } catch {
      entities = undefined;
    }
    try {
      await store.change(async state => {
        const row = rowFor(state, name);
        const current = desiredSources(state.values).get(name);
        if (
          shutdown.signal.aborted ||
          !row ||
          row.lease?.token !== token ||
          row.lease.expires <= Date.now() ||
          !current ||
          current.fingerprint !== plan.fingerprint
        )
          return;
        delete row.lease;
        if (!entities) {
          row.outcome = 'failure';
          row.failedAt = new Date().toISOString();
          // A newly configured source should retry even if its normal interval is long.
          if (!row.finishedAt && row.due !== null)
            row.due = Math.min(row.due, Date.now() + 30_000);
          return;
        }
        row.entities = entities;
        if (legacyNames.has(name))
          await publish(options.providerName(environment, name), entities);
        else await publishAggregate(state);
        const count = options.count?.(entities) ?? entities.length;
        row.delta = count - row.count;
        row.count = count;
        row.outcome = 'success';
        row.finishedAt = new Date().toISOString();
      });
    } catch {
      logger.warn(
        `A live ${label} sync could not publish. The claim will be retried.`,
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
      const desired = desiredSources(state.values);
      if (
        state.active !== state.desired ||
        (!preserveOrphans && Object.keys(state.retained ?? {}).length > 0) ||
        Object.keys(state.rows).length !== desired.size ||
        [...desired].some(([name, plan]) => {
          const row = rowFor(state, name);
          return (
            !row ||
            row.fingerprint !== plan.fingerprint ||
            !isDeepStrictEqual(row.schedule, plan.schedule)
          );
        })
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
            `Live ${label} settings could not finish catalog reconciliation.`,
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
          row.due = nextLiveDue(row.schedule, now);
          return { name, token, plan: desired.get(name)! };
        });
    });
    cached = await store.read();
    for (const { name, token, plan } of claims) {
      const task = run(name, token, plan);
      background.add(task);
      void task.finally(() => background.delete(task));
    }
  }

  await scheduler.scheduleTask({
    id: `ansible-live-${kind}-reconcile`,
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
      return liveSyncSnapshot(await store.read());
    },
    async save(
      expected: string,
      values: Values,
      actor: string,
      upstreamVersion?: string,
    ) {
      const desired = desiredSources(values);
      return store.change(state => {
        if (state.desired !== expected)
          throw new ConflictError(`Stale ${label} settings.`);
        if (
          upstreamVersion !== state.upstreamVersion ||
          !isDeepStrictEqual(state.values, values)
        ) {
          const prior = desiredSources(state.values);
          for (const [name, row] of Object.entries(state.rows)) {
            const next = desired.get(name);
            if (
              (upstreamVersion !== undefined &&
                upstreamVersion !== state.upstreamVersion) ||
              !next ||
              next.fingerprint !== prior.get(name)?.fingerprint ||
              !prior.has(name)
            ) {
              delete row.lease;
              if (next) row.due = Date.now();
            }
          }
          state.values = values;
          state.upstreamVersion = upstreamVersion;
          state.desired = randomUUID();
          state.actor = actor;
          state.failure = false;
          state.applying = false;
        }
        return liveSyncSnapshot(state);
      });
    },
    async providers() {
      return providersFor(await store.read());
    },
    cachedProviders() {
      return providersFor(cached);
    },
  };

  function providersFor(state: LiveSyncState) {
    const desired = desiredSources(state.values);
    return Object.entries(state.rows)
      .filter(([name]) => desired.has(name))
      .map(([name, row]) => ({
        getProviderName: () => options.providerName(environment, name),
        connect: async () => {},
        getSourceId: () => options.sourceId(environment, name),
        name,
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
            if (!active || !desiredSources(current.values).has(name))
              throw new InputError(`The ${label} source is no longer active.`);
            if (active.lease)
              throw new ConflictError(`${label} sync already in progress.`);
            active.due = Date.now();
          });
        },
      }));
  }
}
