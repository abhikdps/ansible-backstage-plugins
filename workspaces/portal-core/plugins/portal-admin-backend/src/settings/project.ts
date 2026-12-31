import {
  link,
  lstat,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { ConfigSources } from '@backstage/config-loader';
import { WinstonLogger } from '@backstage/backend-defaults/rootLogger';
import { loadPortalBoot } from './bootstrap';
import type { PortalSettingsRegistration } from '@ansible/portal-plugin-node';

export { loadSettingsCatalog } from './catalog';

export async function projectPortalSettings(
  registration: PortalSettingsRegistration,
  options?: { output: string; revision: string },
) {
  const output = options?.output ?? process.env.PORTAL_SETTINGS_OUTPUT;
  if (!output || !isAbsolute(output)) {
    throw new Error(
      'Set PORTAL_SETTINGS_OUTPUT to a new absolute config file path.',
    );
  }
  const logger = WinstonLogger.create({
    meta: { service: 'portal-settings-projection' },
  });
  const boot = await loadPortalBoot(
    ConfigSources.default({ watch: false }),
    logger,
    registration,
    options && { mountedRevision: options.revision },
  );
  if (!boot.revision || !boot.projection)
    throw new Error('There is no selected Portal settings revision.');
  const projected = {
    ...boot.projection.data,
    ansible: {
      ...(boot.projection.data.ansible as object),
      portal: { settings: { projectedRevision: boot.revision } },
    },
  };
  const temporary = await mkdtemp(join(dirname(output), '.portal-settings-'));
  const contents = `${JSON.stringify(projected, null, 2)}\n`;
  try {
    const source = join(temporary, 'app-config.json');
    await writeFile(source, contents, {
      mode: 0o600,
    });
    await link(source, output).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST' || !options) throw error;
      const info = await lstat(output);
      if (
        !info.isFile() ||
        info.mode & 0o077 ||
        (await readFile(output, 'utf8')) !== contents
      ) {
        throw new Error(
          'The existing deployment projection does not match the requested revision.',
        );
      }
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  logger.info('Portal settings configuration written.', {
    revision: boot.revision,
  });
}
