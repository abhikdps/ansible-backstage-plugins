const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { provisionLiveSettingsStorage } = require('./start-fresh.cjs');

const memory = { client: 'better-sqlite3', connection: ':memory:' };

async function profileFixture(t, database, { settings = true, catalog } = {}) {
  const directory = await fs.mkdtemp(
    path.join(tmpdir(), 'portal-catalog-test-'),
  );
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const baseConfig = path.join(directory, 'base.yaml');
  const profileConfig = path.join(directory, 'app-config.json');
  const catalogFile = path.join(directory, 'catalog.sqlite');
  await fs.writeFile(
    baseConfig,
    JSON.stringify({
      backend: { database },
      ansible: { portal: { settings: { enabled: settings } } },
    }),
  );
  await fs.writeFile(
    profileConfig,
    JSON.stringify({
      backend: {
        database: {
          plugin: {
            'portal-admin': { connection: { filename: 'portal-admin.sqlite' } },
            ...(catalog && { catalog }),
          },
        },
      },
    }),
  );
  return {
    provision: () => provisionLiveSettingsStorage({ baseConfig, directory }),
    read: async () => JSON.parse(await fs.readFile(profileConfig, 'utf8')),
    directory,
    profileConfig,
    catalogFile,
  };
}

test('provisions a private catalog for an in-memory profile with Portal settings', async t => {
  const profile = await profileFixture(t, memory);
  await profile.provision();
  const config = await profile.read();
  assert.deepEqual(config.backend.database.plugin.catalog.connection, {
    directory: profile.directory,
    filename: 'catalog.sqlite',
  });
  assert.equal((await fs.stat(profile.catalogFile)).mode & 0o777, 0o600);
  assert.equal(
    config.backend.database.plugin['automation-content'].connection.filename,
    'automation-content.sqlite',
  );
  assert.equal(
    (await fs.stat(path.join(profile.directory, 'automation-content.sqlite')))
      .mode & 0o777,
    0o600,
  );

  await fs.writeFile(profile.catalogFile, 'existing catalog');
  await profile.provision();
  assert.equal(
    await fs.readFile(profile.catalogFile, 'utf8'),
    'existing catalog',
  );
  assert.deepEqual(await profile.read(), config);
});

test('upgrades a resumed profile whose catalog connection uses memory', async t => {
  const profile = await profileFixture(t, memory, {
    catalog: {
      connection: { filename: 'file:catalog?mode=memory', flags: [] },
    },
  });
  const adminFile = path.join(profile.directory, 'portal-admin.sqlite');
  await fs.writeFile(adminFile, 'existing setup');
  await profile.provision();

  assert.deepEqual(
    (await profile.read()).backend.database.plugin.catalog.connection,
    {
      directory: profile.directory,
      filename: 'catalog.sqlite',
      flags: [],
    },
  );
  assert.equal(await fs.readFile(adminFile, 'utf8'), 'existing setup');
});

test('provisions storage when Portal settings are enabled without source-specific flags', async t => {
  const profile = await profileFixture(t, memory, { settings: false });
  const config = await profile.read();
  config.ansible = { portal: { settings: { enabled: true } } };
  await fs.writeFile(profile.profileConfig, JSON.stringify(config));
  await profile.provision();
  assert.equal(
    (await profile.read()).backend.database.plugin.catalog.connection.filename,
    'catalog.sqlite',
  );
});

test('keeps deployment catalog storage and skips provisioning when Portal settings are disabled', async t => {
  const profiles = await Promise.all([
    profileFixture(t, memory, { settings: false }),
    profileFixture(t, { client: 'pg', connection: { host: 'localhost' } }),
    profileFixture(t, {
      ...memory,
      plugin: {
        catalog: {
          connection: { directory: '/configured', filename: 'existing.sqlite' },
        },
      },
    }),
    profileFixture(t, {
      client: 'better-sqlite3',
      connection: { directory: '/configured' },
    }),
    profileFixture(t, {
      ...memory,
      plugin: { catalog: { client: 'pg', connection: { host: 'localhost' } } },
    }),
  ]);
  for (const profile of profiles) {
    const before = await fs.readFile(profile.profileConfig, 'utf8');
    await profile.provision();
    const after = await profile.read();
    const recordedBefore = JSON.parse(before);
    for (const owner of ['automation-content', 'aap']) {
      const provisioned = after.backend.database.plugin[owner];
      if (provisioned) {
        assert.equal(provisioned.connection.filename, `${owner}.sqlite`);
        delete after.backend.database.plugin[owner];
      }
    }
    assert.deepEqual(after, recordedBefore);
    await assert.rejects(fs.stat(profile.catalogFile), { code: 'ENOENT' });
  }
});
