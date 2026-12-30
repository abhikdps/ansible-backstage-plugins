import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseService } from '@backstage/backend-plugin-api';
import type { LocalSetup } from './config';

type Client = Awaited<ReturnType<DatabaseService['getClient']>>;
const table = 'setup_enrollments';
const sessionLifetime = 15 * 60 * 1000;

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export async function createSetupSessions(
  db: Client,
  enrollment: LocalSetup['enrollment'],
) {
  await db.raw(`
    CREATE TABLE IF NOT EXISTS setup_enrollments (
      credential_digest TEXT PRIMARY KEY NOT NULL,
      session_digest TEXT UNIQUE,
      expires_at BIGINT NOT NULL
    )
  `);

  const credentialDigest = digest(enrollment.token);

  return {
    async isUnused() {
      return (
        enrollment.expiresAt > Date.now() &&
        !(await db(table)
          .where({ credential_digest: credentialDigest })
          .first('credential_digest'))
      );
    },
    async claim(token: string) {
      if (
        !timingSafeEqual(
          Buffer.from(digest(token), 'hex'),
          Buffer.from(credentialDigest, 'hex'),
        )
      ) {
        return undefined;
      }

      return db.transaction(async transaction => {
        const now = Date.now();
        if (enrollment.expiresAt <= now) {
          return undefined;
        }
        const expiresAt = Math.min(now + sessionLifetime, enrollment.expiresAt);
        const session = randomBytes(32).toString('base64url');
        const inserted = await transaction(table)
          .insert({
            credential_digest: credentialDigest,
            session_digest: digest(session),
            expires_at: expiresAt,
          })
          .onConflict('credential_digest')
          .ignore()
          .returning('credential_digest');
        if (!inserted.length) {
          return undefined;
        }

        const activeClaim = await transaction(table)
          .whereNot('credential_digest', credentialDigest)
          .whereNotNull('session_digest')
          .where('expires_at', '>', now)
          .first('credential_digest');
        if (activeClaim) {
          await transaction(table)
            .where('credential_digest', credentialDigest)
            .delete();
          return undefined;
        }
        return { session, expiresAt };
      });
    },

    async isActive(session: string) {
      return Boolean(
        await db(table)
          .where({
            credential_digest: credentialDigest,
            session_digest: digest(session),
          })
          .where('expires_at', '>', Date.now())
          .first('session_digest'),
      );
    },

    async consume<T>(
      session: string,
      apply: (transaction: Client) => Promise<T>,
    ) {
      return db.transaction(async transaction => {
        const updated = await transaction(table)
          .where({
            credential_digest: credentialDigest,
            session_digest: digest(session),
          })
          .where('expires_at', '>', Date.now())
          .update({ session_digest: null });
        if (updated !== 1) {
          return undefined;
        }
        return apply(transaction);
      });
    },

    async end(session: string) {
      await db(table)
        .where({
          credential_digest: credentialDigest,
          session_digest: digest(session),
        })
        .update({ session_digest: null });
    },
  };
}
