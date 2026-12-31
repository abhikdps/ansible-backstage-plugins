const { build } = require('esbuild');
const { isAbsolute, join } = require('node:path');
const { parseArgs } = require('node:util');

async function main() {
  const { values } = parseArgs({
    options: {
      output: { type: 'string' },
      owner: { type: 'string', multiple: true },
    },
  });
  const { output, owner: owners = [] } = values;
  const supported = [
    'aap',
    'content-management',
    'automation-content',
    'content-development',
  ];
  if (
    !output ||
    !isAbsolute(output) ||
    !output.endsWith('.cjs') ||
    !owners.includes('aap') ||
    owners.some(owner => !supported.includes(owner)) ||
    new Set(owners).size !== owners.length
  ) {
    throw new Error(
      'Supply an absolute .cjs output path and one --owner option per enabled contributor, including aap.',
    );
  }
  await build({
    stdin: {
      contents: `import { portalSettingsRegistration as bundled, settingsOwnerCatalog } from './settingsComposition';
export const portalSettingsRegistration = {
  profile: bundled.profile,
  owners: [${owners.map(owner => `settingsOwnerCatalog[${JSON.stringify(owner)}]`).join(', ')}],
};`,
      resolveDir: join(__dirname, '../src'),
    },
    platform: 'node',
    format: 'cjs',
    bundle: true,
    outfile: output,
    external: ['@backstage/*'],
  });
}

main().catch(error => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
