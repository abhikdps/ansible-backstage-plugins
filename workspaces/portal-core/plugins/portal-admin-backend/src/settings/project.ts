import { link, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { ConfigSources } from '@backstage/config-loader';
import { WinstonLogger } from '@backstage/backend-defaults/rootLogger';
import { loadPortalBoot } from './bootstrap';

async function main() {
  const output = process.env.PORTAL_SETTINGS_OUTPUT;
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
  try {
    const source = join(temporary, 'app-config.json');
    await writeFile(source, `${JSON.stringify(projected, null, 2)}\n`, {
      mode: 0o600,
    });
    await link(source, output);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  logger.info('Portal settings configuration written.', {
    revision: boot.revision,
  });
}

main().catch(error => {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'Portal settings projection failed.'}\n`,
  );
  process.exitCode = 1;
});
