import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseService } from '@backstage/backend-plugin-api';

type Db = Awaited<ReturnType<DatabaseService['getClient']>>;

const lifecycle = 'rhaap_portal_auth_lifecycle';
const recovery = 'rhaap_portal_recovery_claims';
const proofs = 'rhaap_portal_handoff_proofs';

type State = {
  id: number;
  key: string;
  fingerprint: string;
  generation: string;
  ready: boolean;
  recovery_cutoff: number;
};

export async function openLifecycle(db: Db, effectiveAuth: object) {
  const migration = '001_rhaap_portal_auth_lifecycle';
  const redirectMigration = '002_rhaap_redirect_handoff';
  await db.migrate.latest({
    tableName: 'rhaap_portal_auth_migrations',
    migrationSource: {
      getMigrations: async () => [migration, redirectMigration],
      getMigrationName: name => String(name),
      getMigration: async name =>
        name === redirectMigration
          ? {
              async up(client: Db) {
                await client.schema.alterTable(proofs, table => {
                  table.string('refresh');
                  table.string('principal');
                });
              },
              async down(client: Db) {
                await client.schema.alterTable(proofs, table =>
                  table.dropColumns('refresh', 'principal'),
                );
              },
            }
          : {
              async up(client: Db) {
                await client.schema.createTable(lifecycle, table => {
                  table.integer('id').primary();
                  table.string('key').notNullable();
                  table.string('fingerprint').notNullable();
                  table.string('generation').notNullable();
                  table.boolean('ready').notNullable();
                  table.bigInteger('recovery_cutoff').notNullable();
                });
                await client(lifecycle).insert({
                  id: 1,
                  key: randomBytes(32).toString('base64url'),
                  fingerprint: '',
                  generation: '',
                  ready: false,
                  recovery_cutoff: 0,
                });
                await client.schema.createTable(recovery, table => {
                  table.string('credential').primary();
                  table.string('session');
                  table.string('generation').notNullable();
                  table.bigInteger('expires_at').notNullable();
                });
                await client.schema.createTable(proofs, table => {
                  table.string('session').primary();
                  table.string('token').notNullable();
                  table.string('generation').notNullable();
                  table.bigInteger('expires_at').notNullable();
                });
              },
              async down(client: Db) {
                await client.schema.dropTable(proofs);
                await client.schema.dropTable(recovery);
                await client.schema.dropTable(lifecycle);
              },
            },
    },
  });

  const state = await db.transaction(async transaction => {
    // Take the write lock before reading, including on SQLite.
    const row = transaction<State>(lifecycle).where({ id: 1 });
    await row.clone().update({ id: 1 });
    const current = (await row.clone().first())!;
    const fingerprint = createHmac('sha256', current.key)
      .update(JSON.stringify(effectiveAuth))
      .digest('base64url');
    if (current.fingerprint === fingerprint) return current;
    const generation = randomUUID();
    await row.update({ fingerprint, generation, ready: false });
    return { ...current, generation, ready: false };
  });
  const active = (client: Db) =>
    client<State>(lifecycle).where({ id: 1, generation: state.generation });
  const proof = (client: Db, session: string) =>
    client(proofs)
      .where({ session, generation: state.generation })
      .where('expires_at', '>', Date.now());

  return {
    read: () => active(db).first(),
    async issue(
      session: string,
      token: string,
      expiresAt: number,
      redirect?: { refresh: string; principal: string },
    ) {
      await db(proofs).where('expires_at', '<=', Date.now()).delete();
      await db(proofs).insert({
        session,
        token,
        generation: state.generation,
        expires_at: expiresAt,
        ...redirect,
      });
    },
    async hasProof(session: string, token: string) {
      return Boolean(await proof(db, session).where({ token }).first());
    },
    async canRefreshRedirect(session: string, refresh: string) {
      return Boolean(await proof(db, session).where({ refresh }).first());
    },
    async bindRedirectToken(
      session: string,
      refresh: string,
      newRefresh: string,
      principal: string,
      token: string,
    ) {
      const updated = await proof(db, session)
        .where({ refresh, principal })
        .update({ token, refresh: newRefresh });
      return updated === 1;
    },
    async revokeProof(session: string) {
      await db(proofs).where({ session }).delete();
    },
    async complete(session: string, token: string) {
      return db.transaction(async transaction => {
        // Serialize completion with recovery claims before consuming the proof.
        const row = active(transaction);
        const locked = await row.clone().update({ id: 1 });
        if (
          !locked ||
          !(await proof(transaction, session).where({ token }).delete())
        ) {
          return false;
        }
        const updated = await row
          .where({ ready: false })
          .update({ ready: true, recovery_cutoff: Date.now() });
        if (updated) {
          await transaction(recovery)
            .whereNotNull('session')
            .update({ session: null });
        }
        return updated === 1;
      });
    },
    async claim(
      credential: string,
      session: string,
      issuedAt: number,
      expiresAt: number,
    ) {
      return db.transaction(async transaction => {
        const current = active(transaction);
        await current.clone().update({ id: 1 });
        const row = await current.first();
        if (
          !row ||
          issuedAt <= Number(row.recovery_cutoff) ||
          expiresAt <= Date.now()
        ) {
          return false;
        }
        await transaction(recovery)
          .where('expires_at', '<=', Date.now())
          .delete();
        const inserted = await transaction(recovery)
          .insert({
            credential,
            session,
            generation: state.generation,
            expires_at: expiresAt,
          })
          .onConflict('credential')
          .ignore()
          .returning('credential');
        return inserted.length === 1;
      });
    },
    async hasSession(credential: string, session: string) {
      return Boolean(
        await db(recovery)
          .where({ credential, session, generation: state.generation })
          .where('expires_at', '>', Date.now())
          .first(),
      );
    },
    async close(credential: string, session: string) {
      return db(recovery)
        .where({ credential, session, generation: state.generation })
        .update({ session: null });
    },
    async available(credential: string) {
      return !(await db(recovery).where({ credential }).first());
    },
  };
}

export type LifecycleStore = Awaited<ReturnType<typeof openLifecycle>>;
