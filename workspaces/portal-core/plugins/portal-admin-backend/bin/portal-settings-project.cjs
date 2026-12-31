#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const source = path.join(__dirname, '../src/settings/project.ts');
const { projectPortalSettings, loadSettingsCatalog } = fs.existsSync(source)
  ? require('jiti').createJiti(__filename)(source)
  : require('../dist/projection.cjs.js');

Promise.resolve()
  .then(() => projectPortalSettings(loadSettingsCatalog() ?? { owners: [] }))
  .catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
