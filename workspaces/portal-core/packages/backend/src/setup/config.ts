import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Config } from '@backstage/config';

export const SETUP_PLUGIN_ID = 'portal-admin';
export const SETUP_PATH = `/api/${SETUP_PLUGIN_ID}/setup`;

export interface LocalSetup {
  origin: string;
  enrollment: { token: string; expiresAt: number };
}

function isLoopback(host: string) {
  return ['127.0.0.1', '::1', '[::1]'].includes(host);
}

export async function readLocalSetup(
  config: Config,
): Promise<LocalSetup | undefined> {
  const settings = config.getOptionalConfig('ansible.portal.onboarding');
  if (!settings?.getOptionalBoolean('enabled')) {
    return undefined;
  }

  const connection = ['baseUrl', 'token'].map(key =>
    config.getOptionalString(`ansible.rhaap.${key}`),
  );
  const providers = config.getOptionalConfig('auth.providers.rhaap');
  const authEnvironment =
    config.getOptionalString('auth.environment') ?? 'development';
  const providerFields = ['host', 'clientId', 'clientSecret'];
  const oauth = providerFields.map(key =>
    providers?.getOptionalString(`${authEnvironment}.${key}`),
  );
  if ([...connection, ...oauth].every(value => value?.trim())) {
    return undefined;
  }
  const hasOAuth = providers
    ?.keys()
    .some(environment =>
      [...providerFields, 'tokenHost', 'callbackUrl'].some(key =>
        providers.has(`${environment}.${key}`),
      ),
    );
  if (connection.some(value => value !== undefined) || hasOAuth) {
    throw new Error(
      'Resolve the existing AAP configuration before onboarding.',
    );
  }
  if (!settings.getOptionalBoolean('freshInstall')) {
    throw new Error('Local onboarding requires explicit fresh-install intent.');
  }

  const baseUrl = new URL(config.getString('backend.baseUrl'));
  const listener = config.getOptionalString('backend.listen.host');
  if (
    !listener ||
    !isLoopback(listener) ||
    !isLoopback(baseUrl.hostname) ||
    !['http:', 'https:'].includes(baseUrl.protocol) ||
    baseUrl.pathname !== '/' ||
    baseUrl.username ||
    baseUrl.password ||
    baseUrl.search ||
    baseUrl.hash
  ) {
    throw new Error(
      'Local onboarding requires a loopback backend listener and base URL.',
    );
  }

  const database = config.getConfig('backend.database');
  const setupDatabase = database.getOptionalConfig(`plugin.${SETUP_PLUGIN_ID}`);
  if (
    (setupDatabase?.getOptionalString('client') ??
      database.getString('client')) !== 'better-sqlite3' ||
    !isAbsolute(
      setupDatabase?.getOptionalString('connection.directory') ?? '',
    ) ||
    setupDatabase?.getOptionalString('connection.filename') !==
      'portal-admin.sqlite'
  ) {
    throw new Error(
      'Local onboarding requires an absolute SQLite connection directory and portal-admin.sqlite in the portal-admin database scope.',
    );
  }

  const path = settings.getString('credentialFile');
  if (!isAbsolute(path)) {
    throw new Error('The enrollment credential file path must be absolute.');
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      (stat.mode & 0o077) !== 0 ||
      stat.uid !== process.getuid?.() ||
      stat.size > 4096
    ) {
      throw new Error(
        'Use a private enrollment file owned by the backend operator.',
      );
    }
    let input: unknown;
    try {
      input = JSON.parse(await file.readFile('utf8'));
    } catch {
      throw new Error('Invalid enrollment file JSON.');
    }
    const { token, expiresAt } = (input ?? {}) as Record<string, unknown>;
    const expires = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
    if (
      typeof token !== 'string' ||
      !/^[\w-]{43}$/.test(token) ||
      !Number.isFinite(expires) ||
      expires > Date.now() + 60 * 60 * 1000
    ) {
      throw new Error(
        'Use a 32-byte base64url enrollment token and an expiry within one hour.',
      );
    }
    return {
      origin: baseUrl.origin,
      enrollment: { token, expiresAt: expires },
    };
  } finally {
    await file.close();
  }
}
