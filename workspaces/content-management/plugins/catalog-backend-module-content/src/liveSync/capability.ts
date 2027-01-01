import type { Config } from '@backstage/config';
import {
  CATALOG_PROVIDERS_CONTENT,
  getResolvedCatalogProvidersConfig,
  runWithCatalogProvidersConfigRoot,
} from '../catalogProviderConfig';

function sqliteFilename(connection: unknown) {
  if (typeof connection === 'string') return connection;
  if (connection && typeof connection === 'object' && 'filename' in connection)
    return connection.filename;
  return undefined;
}

export function supportsLiveSync(
  config: Config,
  family: 'pahCollections' | 'ansibleGitContents',
) {
  if (config.getOptionalBoolean('ansible.portal.settings.enabled') !== true)
    return false;

  const database = config.getOptionalConfig('backend.database');
  const baseClient = database?.getOptionalString('client');
  const client =
    database?.getOptionalString('plugin.catalog.client') ?? baseClient;
  if (client !== 'pg') {
    if (client !== 'sqlite3' && client !== 'better-sqlite3') return false;
    const filename =
      sqliteFilename(database?.getOptional('plugin.catalog.connection')) ??
      (client === baseClient
        ? sqliteFilename(database?.getOptional('connection'))
        : undefined);
    if (
      filename === '' ||
      (typeof filename === 'string' &&
        (filename.includes(':memory:') ||
          /[?&]mode=memory(?:&|$)/.test(filename)))
    )
      return false;
  }

  // Replica-local schedules retain their original provider and scheduler.
  const providers = runWithCatalogProvidersConfigRoot(
    CATALOG_PROVIDERS_CONTENT,
    () => getResolvedCatalogProvidersConfig(config),
  );
  const containsLocalSchedule = (value: unknown): boolean =>
    value !== null &&
    typeof value === 'object' &&
    (('scope' in value && value.scope === 'local') ||
      Object.values(value).some(containsLocalSchedule));
  return !providers
    ?.keys()
    .some(environment =>
      containsLocalSchedule(
        providers.getOptional(`${environment}.sync.${family}`),
      ),
    );
}
