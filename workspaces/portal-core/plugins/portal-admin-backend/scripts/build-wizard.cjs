const path = require('node:path');
const { appendFile, readFile } = require('node:fs/promises');
const { build, transform } = require('esbuild');

// BUI ships component CSS in JavaScript modules that inject unnonced style
// tags. Emit that CSS as a stylesheet for the standalone page's CSP.
const buiRoot = path.dirname(require.resolve('@backstage/ui/package.json'));
function buiStyles(stylesheets, workingDir) {
  return {
    name: 'portal-bui-styles',
    setup(builder) {
      builder.onLoad({ filter: /\.module\.css\.esm\.js$/ }, async args => {
        if (!args.path.startsWith(buiRoot + path.sep)) return undefined;
        const source = await readFile(args.path, 'utf8');
        const declaration = source.match(/^var (\w+) = (".*");$/m);
        const styleImport = source.match(/^import styleInject from .*;$/m);
        const call = declaration && `styleInject(${declaration[1]});`;
        if (!declaration || !styleImport || !source.includes(call)) {
          throw new Error(
            `Unrecognized BUI stylesheet module ${path.basename(args.path)}`,
          );
        }
        const sourcePath = path.relative(workingDir, args.path);
        stylesheets.set(sourcePath, JSON.parse(declaration[2]));
        return {
          contents: source
            .replace(styleImport[0], '')
            .replace(declaration[0], '')
            .replace(call, ''),
          loader: 'js',
          resolveDir: path.dirname(args.path),
        };
      });
    },
  };
}

async function buildWizard() {
  const workingDir = path.resolve(__dirname, '..');
  const stylesheets = new Map();
  const { metafile } = await build({
    absWorkingDir: workingDir,
    stdin: {
      contents:
        "import '@backstage/ui/css/styles.css'; import './dev/setup-wizard/wizard';",
      resolveDir: workingDir,
      sourcefile: 'wizard-entry.tsx',
    },
    outfile: 'dist/setup-wizard/wizard.js',
    bundle: true,
    plugins: [buiStyles(stylesheets, workingDir)],
    metafile: true,
    minify: true,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    target: 'es2022',
  });
  const includedStyles = Object.entries(
    metafile.outputs['dist/setup-wizard/wizard.js'].inputs,
  )
    .filter(([name, input]) => input.bytesInOutput && stylesheets.has(name))
    .map(([name]) => stylesheets.get(name));
  if (!includedStyles.length) {
    throw new Error(
      'No BUI component styles were included in the wizard build.',
    );
  }
  const { code } = await transform(includedStyles.join('\n'), {
    loader: 'css',
    minify: true,
    target: 'es2022',
  });
  await appendFile(path.join(workingDir, 'dist/setup-wizard/wizard.css'), code);
}

module.exports = buildWizard;
if (require.main === module) {
  buildWizard().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
