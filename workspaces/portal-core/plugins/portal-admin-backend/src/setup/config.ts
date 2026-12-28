import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Config } from '@backstage/config';

export const SETUP_PLUGIN_ID = 'portal-admin';
export const SETUP_PATH = `/api/${SETUP_PLUGIN_ID}/setup`;

export interface LocalSetup {
  origin: string;
  enrollment: { token: string; expiresAt: number };
  wizard?: {
    allowedAapUrls: string[];
    localDev: boolean;
    appUrl: string;
    callbackUrl: string;
  };
}

export function isLoopback(host: string) {
  return ['127.0.0.1', '::1', '[::1]'].includes(host);
}

const providerFields = ['host', 'clientId', 'clientSecret'];

function aapConnection(config: Config) {
  return ['baseUrl', 'token'].map(key =>
    config.getOptionalString(`ansible.rhaap.${key}`),
  );
}

export function hasCompleteAapConfig(config: Config) {
  const environment =
    config.getOptionalString('auth.environment') ?? 'development';
  const oauth = providerFields.map(key =>
    config.getOptionalString(`auth.providers.rhaap.${environment}.${key}`),
  );
  return [...aapConnection(config), ...oauth].every(value => value?.trim());
}

export function checkLocalSettingsDatabase(config: Config) {
  const database = config.getConfig('backend.database');
  const setupDatabase = database.getOptionalConfig(`plugin.${SETUP_PLUGIN_ID}`);
  const directory =
    setupDatabase?.getOptionalString('connection.directory') ?? '';
  const filename =
    setupDatabase?.getOptionalString('connection.filename') ?? '';
  if (
    (setupDatabase?.getOptionalString('client') ??
      database.getString('client')) !== 'better-sqlite3' ||
    !isAbsolute(directory) ||
    filename !== 'portal-admin.sqlite'
  ) {
    throw new Error(
      'Local onboarding requires an absolute SQLite connection directory and portal-admin.sqlite in the portal-admin database scope.',
    );
  }
  return join(directory, filename);
}

export async function requireSettingsDatabaseFile(config: Config) {
  const path = checkLocalSettingsDatabase(config);
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      throw new Error(
        'The local portal settings database is missing. Provision it for a fresh installation or restore it from backup.',
      );
    }
    throw error;
  });
  if (!info.isFile()) {
    throw new Error(
      'The local portal settings database path must point to a file.',
    );
  }
}

export async function readLocalSetup(
  config: Config,
): Promise<LocalSetup | undefined> {
  const settings = config.getOptionalConfig('ansible.portal.onboarding');
  if (!settings?.getOptionalBoolean('enabled')) {
    return undefined;
  }

  if (hasCompleteAapConfig(config)) {
    return undefined;
  }
  const providers = config.getOptionalConfig('auth.providers.rhaap');
  const hasOAuth = providers
    ?.keys()
    .some(environment =>
      [...providerFields, 'tokenHost', 'callbackUrl'].some(key =>
        providers.has(`${environment}.${key}`),
      ),
    );
  if (aapConnection(config).some(value => value !== undefined) || hasOAuth) {
    throw new Error(
      'Resolve the existing AAP configuration before onboarding.',
    );
  }
  if (!settings.getOptionalBoolean('freshInstall')) {
    throw new Error('Local onboarding requires explicit fresh-install intent.');
  }

  const baseUrl = new URL(config.getString('backend.baseUrl'));
  const listener = config.getOptionalString('backend.listen.host');
  const allowedAapUrls = settings.getOptionalStringArray('allowedAapUrls');
  const localDev = settings.getOptionalBoolean('localDev') ?? false;
  const local =
    !!listener && isLoopback(listener) && isLoopback(baseUrl.hostname);
  if (
    (!local && !(allowedAapUrls?.length && baseUrl.protocol === 'https:')) ||
    !['http:', 'https:'].includes(baseUrl.protocol) ||
    baseUrl.pathname !== '/' ||
    baseUrl.username ||
    baseUrl.password ||
    baseUrl.search ||
    baseUrl.hash
  ) {
    throw new Error(
      'Use a loopback listener or HTTPS with deployment-approved AAP URLs.',
    );
  }

  checkLocalSettingsDatabase(config);

  const path = settings.getString('credentialFile');
  if (!isAbsolute(path)) {
    throw new Error('The enrollment credential file path must be absolute.');
  }
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const credentialStat = await file.stat();
    if (
      !credentialStat.isFile() ||
      (credentialStat.mode & 0o077) !== 0 ||
      credentialStat.uid !== process.getuid?.() ||
      credentialStat.size > 4096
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
    const environment =
      config.getOptionalString('auth.environment') ?? 'development';
    const appUrl = new URL(
      config.getOptionalString('app.baseUrl') ?? baseUrl.origin,
    );
    if (
      localDev &&
      (!local ||
        !isLoopback(appUrl.hostname) ||
        allowedAapUrls?.length ||
        process.env.NODE_ENV === 'production')
    ) {
      throw new Error(
        'Supervised onboarding requires loopback Portal URLs and selects the AAP gateway in the wizard.',
      );
    }
    if (
      !['https:', 'http:'].includes(appUrl.protocol) ||
      appUrl.username ||
      appUrl.password ||
      (!local && appUrl.protocol !== 'https:')
    ) {
      throw new Error(
        'Use a trusted Portal application URL during onboarding.',
      );
    }
    return {
      origin: baseUrl.origin,
      enrollment: { token, expiresAt: expires },
      ...((localDev || allowedAapUrls?.length) && {
        wizard: {
          allowedAapUrls: allowedAapUrls ?? [],
          localDev,
          appUrl: appUrl.href,
          callbackUrl:
            config.getOptionalString(
              `auth.providers.rhaap.${environment}.callbackUrl`,
            ) ?? new URL('/api/auth/rhaap/handler/frame', baseUrl).href,
        },
      }),
    };
  } finally {
    await file.close();
  }
}
