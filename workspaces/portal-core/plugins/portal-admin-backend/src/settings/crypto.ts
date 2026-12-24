import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function settingsKey() {
  const secret = process.env.BACKEND_SECRET ?? '';
  const key = Buffer.from(secret, 'base64');
  if (key.length !== 32 || key.toString('base64') !== secret) {
    throw new Error(
      'Set BACKEND_SECRET to a base64-encoded 32-byte settings key.',
    );
  }
  return key;
}

export function encryptSettings(key: Buffer, revision: string, value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(revision));
  const ciphertext = Buffer.concat([
    cipher.update(value, 'utf8'),
    cipher.final(),
  ]);
  return [
    'v1',
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    ciphertext.toString('base64'),
  ].join('.');
}

export function decryptSettings(
  key: Buffer,
  revision: string,
  envelope: string,
) {
  try {
    const [version, iv, tag, ciphertext, extra] = envelope.split('.');
    if (version !== 'v1' || !iv || !tag || !ciphertext || extra !== undefined) {
      throw new Error('Invalid settings envelope.');
    }
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(iv, 'base64'),
    );
    decipher.setAAD(Buffer.from(revision));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new Error(
      'The selected portal settings revision could not be decrypted.',
    );
  }
}
