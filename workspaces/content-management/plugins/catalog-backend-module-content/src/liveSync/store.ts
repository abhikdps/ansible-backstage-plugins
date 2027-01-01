import type { DatabaseService } from '@backstage/backend-plugin-api';
import type { Entity } from '@backstage/catalog-model';
import type { Values } from '@ansible/portal-plugin-node';

type Client = Awaited<ReturnType<DatabaseService['getClient']>>;
export type LiveSyncKind = 'pah' | 'git' | 'oci';

const tableName = (kind: LiveSyncKind) => `ansible_${kind}_live_settings`;

export async function ensureLiveSyncMode(
  database: DatabaseService,
  live: boolean,
  kind: LiveSyncKind,
  label: string,
  databaseName = 'catalog',
) {
  const db = await database.getClient();
  if (live && isSqlite(db)) {
    const filename = db.client.config.connection?.filename;
    if (
      typeof filename !== 'string' ||
      !filename ||
      filename.includes(':memory:') ||
      /[?&]mode=memory(?:&|$)/.test(filename)
    ) {
      throw new Error(
        `Live ${label} requires a persistent ${databaseName} database. Configure a SQLite file or PostgreSQL.`,
      );
    }
  }
  if (!live && (await db.schema.hasTable(tableName(kind))))
    throw new Error(
      `The ${databaseName} database has live ${label} settings. Keep live ${label} enabled until the sources are migrated back to startup configuration.`,
    );
}

function isSqlite(db: Client) {
  return ['sqlite3', 'better-sqlite3'].includes(db.client.config.client);
}

export type LiveSchedule = {
  interval: number | null;
  cron?: string;
  timeout: number;
  delay: number;
};

export type LiveSyncRow = {
  schedule: LiveSchedule;
  fingerprint?: string;
  due: number | null;
  lease?: { token: string; expires: number };
  writer?: { token: string; expires: number };
  outcome: 'pending' | 'success' | 'failure';
  finishedAt?: string;
  failedAt?: string;
  count: number;
  delta: number;
  entities?: Entity[];
};

export type LiveSyncState = {
  desired: string;
  active: string;
  values: Values;
  actor: string;
  failure: boolean;
  applying?: boolean;
  catalogVersion?: string;
  catalogFailureVersion?: string;
  policyOrder?: number;
  upstreamVersion?: string;
  /** Provider registrations persisted during the initial migration. */
  legacy: string[];
  environment: string;
  rows: Record<string, LiveSyncRow>;
  retained?: Record<string, LiveSyncRow>;
};

export async function createLiveStore(
  db: Client,
  kind: LiveSyncKind,
  seed: () => LiveSyncState,
) {
  const table = tableName(kind);
  const revisions = `ansible_${kind}_live_revisions`;
  async function remember(client: Client, state: LiveSyncState) {
    await client(revisions).insert({
      id: state.desired,
      actor: state.actor,
      saved_at: Date.now(),
      settings: JSON.stringify(state.values),
    });
  }

  const migration = `001_live_${kind}_settings`;
  await db.migrate.latest({
    tableName: `ansible_${kind}_live_migrations`,
    migrationSource: {
      getMigrations: async () => [migration],
      getMigrationName: name => String(name),
      getMigration: async () => ({
        async up(client: Client) {
          await client.schema.createTable(table, builder => {
            builder.integer('id').primary();
            builder.text('document').notNullable();
          });
          await client.schema.createTable(revisions, builder => {
            builder.string('id').primary();
            builder.string('actor').notNullable();
            builder.bigInteger('saved_at').notNullable();
            builder.text('settings').notNullable();
          });
          const initial = seed();
          await client(table).insert({
            id: 1,
            document: JSON.stringify(initial),
          });
          await remember(client, initial);
        },
        async down(client: Client) {
          await client.schema.dropTable(table);
          await client.schema.dropTable(revisions);
        },
      }),
    },
  });

  const sqlite = isSqlite(db);
  let pending = Promise.resolve();
  async function run<T>(
    client: Client,
    operation: (state: LiveSyncState) => T | Promise<T>,
    lock: boolean,
  ) {
    const query = client(table).where({ id: 1 }).select('document');
    const row = await (lock ? query.forUpdate() : query).first();
    if (!row) throw new Error(`Missing ${kind} runtime settings.`);
    const state = JSON.parse(row.document) as LiveSyncState;
    const previous = state.desired;
    const result = await operation(state);
    const next = JSON.stringify(state);
    if (state.desired !== previous) {
      await client.transaction(async tx => {
        await remember(tx, state);
        await tx(table).where({ id: 1 }).update({ document: next });
      });
    } else if (next !== row.document) {
      await client(table).where({ id: 1 }).update({ document: next });
    }
    return result;
  }
  return {
    async withLockedState<T>(
      operation: (state: LiveSyncState, tx: Client) => Promise<T>,
    ) {
      if (!sqlite) {
        return db.transaction(async tx =>
          run(tx, state => operation(state, tx), true),
        );
      }
      const result = pending.then(() =>
        db.transaction(async tx =>
          run(tx, state => operation(state, tx), false),
        ),
      );
      pending = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    async read(): Promise<LiveSyncState> {
      return run(db, state => state, false);
    },
    async change<T>(operation: (state: LiveSyncState) => T | Promise<T>) {
      if (!sqlite) return db.transaction(tx => run(tx, operation, true));
      // The local SQLite catalog uses a single connection and a single backend.
      // Maintain the publication lock without holding its only DB connection.
      const result = pending.then(() => run(db, operation, false));
      pending = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}
