import { ConfigReader, type Config } from '@backstage/config';
import { ConfigSources } from '@backstage/config-loader';
import type { Values } from '../setupSettings';

export function hasConfigDeclaration(data: unknown, path: string) {
  let value = data;
  for (const segment of path.split('.')) {
    if (value === null) return true;
    if (typeof value !== 'object' || !value || !Object.hasOwn(value, segment))
      return false;
    value = (value as Values)[segment];
  }
  return value !== undefined;
}

/** Read deployment inputs without the projected Portal settings revision. */
export async function readLiveOperatorSettings() {
  const stream = ConfigSources.default({ watch: false }).readConfigData();
  try {
    const { value } = await stream.next();
    const configs = (value?.configs ?? []).filter(
      source =>
        !new ConfigReader(source.data).has(
          'ansible.portal.settings.projectedRevision',
        ),
    );
    return {
      config: ConfigReader.fromConfigs(configs),
      has: (path: string) =>
        configs.some(source => hasConfigDeclaration(source.data, path)),
    };
  } finally {
    await stream.return();
  }
}

export async function readLiveOperatorConfig() {
  return (await readLiveOperatorSettings()).config;
}

/** The settings editor and its owner must select the same persistence mode. */
export function supportsPersistentLiveSettings(
  config: Config,
  pluginId: string,
) {
  if (config.getOptionalBoolean('ansible.portal.settings.enabled') !== true)
    return false;
  const database = config.getOptionalConfig('backend.database');
  const base = database?.getOptionalString('client');
  const client =
    database?.getOptionalString(`plugin.${pluginId}.client`) ?? base;
  if (client === 'pg') return true;
  if (client !== 'sqlite3' && client !== 'better-sqlite3') return false;

  const filename = (connection: unknown) => {
    if (typeof connection === 'string') return connection;
    if (
      connection &&
      typeof connection === 'object' &&
      'filename' in connection
    )
      return connection.filename;
    return undefined;
  };
  const file =
    filename(database?.getOptional(`plugin.${pluginId}.connection`)) ??
    (client === base
      ? filename(database?.getOptional('connection'))
      : undefined);
  return (
    file === undefined ||
    (typeof file === 'string' &&
      Boolean(file) &&
      !file.includes(':memory:') &&
      !/[?&]mode=memory(?:&|$)/.test(file))
  );
}
