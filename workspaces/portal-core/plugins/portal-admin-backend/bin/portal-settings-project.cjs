#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const compiled = path.join(__dirname, '../dist/projection.cjs.js');
const { projectPortalSettings } = fs.existsSync(compiled)
  ? require(compiled)
  : require('jiti').createJiti(__filename)('../src/settings/project.ts');

projectPortalSettings({ owners: [] }).catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
