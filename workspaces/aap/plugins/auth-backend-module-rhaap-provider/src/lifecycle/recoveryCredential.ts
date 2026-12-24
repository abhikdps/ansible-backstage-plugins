import { createHash, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const maximumLifetime = 60 * 60 * 1000;

export function digest(value: string) {
  return createHash('sha256').update(value).digest('base64url');
}

export function equal(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function readRecoveryCredential(path: string | undefined) {
  if (!path) return undefined;
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      (stat.mode & 0o077) !== 0 ||
      stat.uid !== process.getuid?.() ||
      stat.size > 4096
    ) {
      return undefined;
    }
    const value = JSON.parse(await file.readFile('utf8'));
    if (typeof value?.token !== 'string' || !/^[\w-]{43}$/.test(value.token)) {
      return undefined;
    }
    const issuedAt = Date.parse(value.issuedAt);
    const expiresAt = Date.parse(value.expiresAt);
    const now = Date.now();
    if (
      !(
        issuedAt <= now &&
        now < expiresAt &&
        expiresAt - issuedAt <= maximumLifetime
      )
    ) {
      return undefined;
    }
    return { hash: digest(value.token), issuedAt, expiresAt };
  } finally {
    await file.close();
  }
}
