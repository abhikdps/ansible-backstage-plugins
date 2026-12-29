const path = require('node:path');
const { build } = require('esbuild');

function buildWizard() {
  return build({
    absWorkingDir: path.resolve(__dirname, '..'),
    stdin: {
      contents:
        "import '@backstage/ui/css/styles.css'; import './dev/setup-wizard/wizard';",
      resolveDir: path.resolve(__dirname, '..'),
      sourcefile: 'wizard-entry.tsx',
    },
    outfile: 'dist/setup-wizard/wizard.js',
    bundle: true,
    minify: true,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    target: 'es2022',
  });
}

module.exports = buildWizard;
if (require.main === module) {
  buildWizard().catch(() => {
    process.exitCode = 1;
  });
}
