#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const source = path.join(__dirname, '../src/settings/rollout.ts');
const { runDeploymentRollout } = fs.existsSync(source)
  ? require('jiti').createJiti(__filename)(source)
  : require('../dist/rollout.cjs.js');

runDeploymentRollout(process.argv[2])
  .then(result => {
    const { lease: _lease, lease_expires: _expires, ...status } = result ?? {};
    process.stdout.write(JSON.stringify(status, null, 2) + '\n');
    if (status.state === 'failed') process.exitCode = 1;
  })
  .catch(error => {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  });
