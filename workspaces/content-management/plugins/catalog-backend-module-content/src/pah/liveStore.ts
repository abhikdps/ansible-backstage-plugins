import type { DatabaseService } from '@backstage/backend-plugin-api';
import type { Entity } from '@backstage/catalog-model';
import type { Values } from '@ansible/portal-plugin-node';

type Client = Awaited<ReturnType<DatabaseService['getClient']>>;
const table = 'ansible_pah_live_settings';
const revisions = 'ansible_pah_live_revisions';

export async function ensurePahMode(database: DatabaseService, live: boolean) {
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
        'Live PAH requires a persistent catalog database. Configure a catalog SQLite file or PostgreSQL.',
      );
    }
  }
  if (!live && (await db.schema.hasTable(table)))
    throw new Error(
      'This catalog has live PAH settings. Keep live PAH enabled until the sources are migrated back to startup configuration.',
    );
}

function isSqlite(db: Client) {
  return ['sqlite3', 'better-sqlite3'].includes(db.client.config.client);
}

export type PahSchedule = {
  interval: number | null;
  cron?: string;
  timeout: number;
  delay: number;
};

export type PahSyncRow = {
  schedule: PahSchedule;
  due: number | null;
  lease?: { token: string; expires: number };
  outcome: 'pending' | 'success' | 'failure';
  finishedAt?: string;
  failedAt?: string;
  count: number;
  delta: number;
  entities?: Entity[];
};

export type PahLiveState = {
  desired: string;
  active: string;
  values: Values;
  actor: string;
  failure: boolean;
  applying?: boolean;
  /** Provider registrations persisted during the initial migration. */
  legacy: string[];
  environment: string;
  rows: Record<string, PahSyncRow>;
  retained?: Record<string, PahSyncRow>;
};

export async function createPahLiveStore(db: Client, seed: () => PahLiveState) {
  async function remember(client: Client, state: PahLiveState) {
    await client(revisions).insert({
      id: state.desired,
      actor: state.actor,
      saved_at: Date.now(),
      settings: JSON.stringify(state.values),
    });
  }

  const migration = '001_live_pah_settings';
  await db.migrate.latest({
    tableName: 'ansible_pah_live_migrations',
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
    operation: (state: PahLiveState) => T | Promise<T>,
    lock: boolean,
  ) {
    const query = client(table).where({ id: 1 }).select('document');
    const row = await (lock ? query.forUpdate() : query).first();
    if (!row) throw new Error('Missing PAH runtime settings.');
    const state = JSON.parse(row.document) as PahLiveState;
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
    async read(): Promise<PahLiveState> {
      return run(db, state => state, false);
    },
    async change<T>(operation: (state: PahLiveState) => T | Promise<T>) {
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
