/** @jest-environment node */
import { mockServices, TestDatabases } from '@backstage/backend-test-utils';
import { booleanLiveValues, createLiveSettingsStore } from './store';

const databases = TestDatabases.create({ ids: ['SQLITE_3'] });

it('seeds once from startup and preserves an explicit live clear across a restart', async () => {
  const client = await databases.init('SQLITE_3');
  const database = mockServices.database.mock({
    getClient: async () => client,
  });
  const store = await createLiveSettingsStore(database);
  const enrollment = await store.section({
    id: 'feedback',
    locked: false,
    ...booleanLiveValues('enabled'),
  });
  expect((await enrollment.read()).values).toEqual({});

  const migrated = await store.section({
    id: 'feedback',
    locked: false,
    ...booleanLiveValues('enabled', false),
  });
  const selection = await migrated.read();
  expect(selection.values).toEqual({ enabled: false });
  const changes = await Promise.allSettled([
    migrated.save(selection.live.desiredVersion, { enabled: true }, 'editor'),
    migrated.save(selection.live.desiredVersion, {}, 'editor'),
  ]);
  expect(changes.filter(change => change.status === 'fulfilled')).toHaveLength(
    1,
  );

  const current = await migrated.read();
  await migrated.save(current.live.desiredVersion, {}, 'editor');
  const restarted = await createLiveSettingsStore(database);
  const restored = await restarted.section({
    id: 'feedback',
    locked: false,
    ...booleanLiveValues('enabled', true),
  });
  expect((await restored.read()).values).toEqual({});
});

it('rejects a write under an operator lock or with unexpected fields', async () => {
  const client = await databases.init('SQLITE_3');
  const database = mockServices.database.mock({
    getClient: async () => client,
  });
  const store = await createLiveSettingsStore(database);
  const settings = await store.section({
    id: 'refresh',
    locked: true,
    ...booleanLiveValues('enabled'),
  });
  const current = await settings.read();
  await expect(
    settings.save(current.live.desiredVersion, { enabled: false }, 'editor'),
  ).rejects.toThrow(/locked/);

  const unlocked = await store.section({
    id: 'refresh',
    locked: false,
    ...booleanLiveValues('enabled'),
  });
  await expect(
    unlocked.save(current.live.desiredVersion, { extra: true }, 'editor'),
  ).rejects.toThrow(/invalid/);
  expect(await unlocked.read()).toEqual(current);
});
