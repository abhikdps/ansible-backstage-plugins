import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseService } from '@backstage/backend-plugin-api';
import { ConflictError } from '@backstage/errors';
import {
  InvalidSetupSettings,
  type LiveSettingsSnapshot,
  type Values,
} from '../setupSettings';

type Client = Awaited<ReturnType<DatabaseService['getClient']>>;
type SettingsRow = {
  section: string;
  revision: string;
  document: string;
  actor: string | null;
};
const table = 'ansible_portal_live_settings';
const migration = '001_portal_live_settings';

export async function createLiveSettingsStore(database: DatabaseService) {
  const db = await database.getClient();
  await db.migrate.latest({
    tableName: 'ansible_portal_live_settings_migrations',
    migrationSource: {
      getMigrations: async () => [migration],
      getMigrationName: () => migration,
      getMigration: async () => ({
        up: (client: Client) =>
          client.schema.createTable(table, builder => {
            builder.string('section').primary();
            builder.string('revision').notNullable();
            builder.text('document').notNullable();
            builder.text('actor').nullable();
          }),
        down: (client: Client) => client.schema.dropTable(table),
      }),
    },
  });

  return {
    async section(options: {
      id: string;
      seed: Values;
      locked: boolean;
      accepts(values: Values): boolean;
    }) {
      const { id, seed, locked, accepts } = options;
      if (!accepts(seed))
        throw new InvalidSetupSettings('Invalid live settings seed.');
      const rows = () => db<SettingsRow>(table);
      const settings = () => rows().where({ section: id });
      async function readRow() {
        const row = await settings().first();
        if (!row) throw new Error('Live settings are not initialized.');
        return row;
      }

      await rows()
        .insert({
          section: id,
          revision: randomUUID(),
          document: JSON.stringify(seed),
          actor: null,
        })
        .onConflict('section')
        .ignore();
      if (Object.keys(seed).length) {
        // Enrollment can initialize the store before the first saved startup values are loaded.
        await settings()
          .where({ document: '{}' })
          .whereNull('actor')
          .update({
            revision: randomUUID(),
            document: JSON.stringify(seed),
          });
      }

      function snapshot(
        revision: string,
        values: Values,
      ): LiveSettingsSnapshot {
        return {
          values,
          live: {
            desiredVersion: revision,
            activeVersion: revision,
            state: 'active',
          },
        };
      }
      return {
        async read() {
          const row = await readRow();
          return snapshot(row.revision, JSON.parse(row.document));
        },
        async save(expected: string, values: Values, actor: string) {
          if (locked || !accepts(values)) {
            throw new InvalidSetupSettings(
              'This setting is locked or invalid.',
            );
          }
          const current = await readRow();
          if (current.revision !== expected)
            throw new ConflictError('Stale live settings.');
          if (isDeepStrictEqual(JSON.parse(current.document), values))
            return snapshot(expected, values);
          const revision = randomUUID();
          const updated = await settings()
            .where({ revision: expected })
            .update({
              revision,
              document: JSON.stringify(values),
              actor,
            });
          if (updated !== 1) throw new ConflictError('Stale live settings.');
          return snapshot(revision, values);
        },
      };
    },
  };
}

export function booleanLiveValues(field: string, seed?: boolean) {
  return {
    seed: seed === undefined ? {} : { [field]: seed },
    accepts(values: Values) {
      return Object.entries(values).every(
        ([key, value]) => key === field && typeof value === 'boolean',
      );
    },
  };
}
