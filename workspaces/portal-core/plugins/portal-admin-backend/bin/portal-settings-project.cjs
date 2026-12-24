#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const compiled = path.join(__dirname, '../dist/projection.cjs.js');
if (fs.existsSync(compiled)) {
  require(compiled);
} else {
  require('jiti').createJiti(__filename)('../src/settings/project.ts');
}
