/** @jest-environment node */
import { mockServices, TestDatabases } from '@backstage/backend-test-utils';
import { ConfigReader } from '@backstage/config';
import type { EntityProviderConnection } from '@backstage/plugin-catalog-node';
import { createDeferred } from '@backstage/types';
import { createLivePah } from './liveService';
import type { PAHService } from './PAHClient';

const databases = TestDatabases.create({ ids: ['SQLITE_3'] });

it.each(['content', 'rhaap'])(
  'keeps %s provider identities, schedules and old data through live edits and retirement',
  async root => {
    const db = await databases.init('SQLITE_3');
    const scheduler = mockServices.scheduler.mock();
    const lifecycle = mockServices.rootLifecycle.mock();
    const fetch = jest.fn<
      ReturnType<PAHService['syncCollectionsByRepositories']>,
      Parameters<PAHService['syncCollectionsByRepositories']>
    >();
    fetch.mockResolvedValue([]);
    const deployment = {
      ansible: {
        rhaap: { baseUrl: 'https://pah.example.test', token: 'fixture' },
      },
      catalog: { providers: { [root]: { development: {} } } },
    };
    const config = new ConfigReader({
      ...deployment,
      catalog: {
        providers: {
          [root]: {
            development: {
              sync: {
                pahCollections: {
                  enabled: true,
                  repositories: [
                    { name: 'original' },
                    {
                      name: 'retained',
                      schedule: {
                        frequency: { minutes: 12 },
                        timeout: { minutes: 3 },
                      },
                    },
                  ],
                  schedule: {
                    frequency: { minutes: 60 },
                    timeout: { minutes: 5 },
                  },
                },
              },
            },
          },
        },
      },
    });
    const options = {
      config,
      operator: new ConfigReader(deployment),
      database: mockServices.database.mock({ getClient: async () => db }),
      logger: mockServices.logger.mock(),
      scheduler,
      lifecycle,
      client: { syncCollectionsByRepositories: fetch },
    };

    try {
      const manager = await createLivePah(options);
      const connections = new Map<string, jest.Mock>();
      for (const provider of manager.entityProviders) {
        const applyMutation = jest.fn();
        connections.set(provider.getProviderName(), applyMutation);
        await provider.connect({
          applyMutation,
          refresh: jest.fn(),
        } as EntityProviderConnection);
      }
      const initial = await manager.read();
      expect(initial.values.repositories).toEqual([
        { name: 'original' },
        { name: 'retained', frequency: 12, timeout: 3 },
      ]);
      expect(
        connections.has('PAHCollectionProvider:development:original'),
      ).toBe(true);

      const runningScheduler = mockServices.scheduler.mock();
      const runningLifecycle = mockServices.rootLifecycle.mock();
      const running = await createLivePah({
        ...options,
        scheduler: runningScheduler,
        lifecycle: runningLifecycle,
      });
      for (const provider of running.entityProviders) {
        await provider.connect({
          applyMutation: connections.get(provider.getProviderName())!,
          refresh: jest.fn(),
        });
      }
      const run = () =>
        runningScheduler.scheduleTask.mock.calls[0][0].fn(
          new AbortController().signal,
        );
      const originalFetch = createDeferred<[]>();
      const started = createDeferred<void>();
      fetch.mockImplementation(async names => {
        if (!names.includes('original')) return [];
        started.resolve();
        return originalFetch;
      });
      const original = (await running.providers()).find(
        provider => provider.getPahRepositoryName() === 'original',
      )!;
      await original.triggerLiveSync!();
      await run();
      await started;
      await running.save(
        initial.live.desiredVersion,
        {
          ...initial.values,
          repositories: [{ name: 'retained' }, { name: 'added' }],
        },
        'user:default/admin',
      );
      await expect(
        running.save(initial.live.desiredVersion, {}, 'user:default/admin'),
      ).rejects.toThrow('Stale');
      await run();
      const retiredConnection = connections.get(
        'PAHCollectionProvider:development:original',
      )!;
      expect(retiredConnection).toHaveBeenLastCalledWith({
        type: 'full',
        entities: [],
      });
      const mutations = retiredConnection.mock.calls.length;
      originalFetch.resolve([]);
      await new Promise(resolve => setImmediate(resolve));
      await runningLifecycle.addBeforeShutdownHook.mock.calls[0][0]();
      expect(retiredConnection).toHaveBeenCalledTimes(mutations);
      expect(
        (await running.providers()).map(provider =>
          provider.getPahRepositoryName(),
        ),
      ).toEqual(['retained', 'added']);
      const status = await running.read();
      expect(status.live.desiredVersion).toBe(status.live.activeVersion);
      await expect(
        db('ansible_pah_live_revisions').select('actor'),
      ).resolves.toEqual([
        { actor: 'migration' },
        { actor: 'user:default/admin' },
      ]);
    } finally {
      await db.destroy();
    }
  },
);

const postgres = TestDatabases.create({
  ids: ['POSTGRES_17'],
  disableDocker: true,
});

const describePostgres = postgres.supports('POSTGRES_17')
  ? describe
  : describe.skip;
describePostgres('PAH workers on PostgreSQL', () => {
  it('coordinates overlapping workers and fences an expired claim', async () => {
    const db = await postgres.init('POSTGRES_17');
    const config = new ConfigReader({
      ansible: {
        rhaap: { baseUrl: 'https://pah.example.test', token: 'fixture' },
      },
      catalog: {
        providers: {
          content: {
            development: {
              sync: { pahCollections: { repositories: [{ name: 'managed' }] } },
            },
          },
        },
      },
    });
    async function worker() {
      const scheduler = mockServices.scheduler.mock();
      const lifecycle = mockServices.rootLifecycle.mock();
      const started = createDeferred<void>();
      const release = createDeferred<[]>();
      const published = createDeferred<void>();
      const fetch = jest.fn(async () => {
        started.resolve();
        return release;
      });
      const apply = jest.fn(async () => {
        published.resolve();
      });
      const service = await createLivePah({
        config,
        operator: config,
        database: mockServices.database.mock({ getClient: async () => db }),
        scheduler,
        lifecycle,
        logger: mockServices.logger.mock(),
        client: { syncCollectionsByRepositories: fetch },
      });
      for (const provider of service.entityProviders) {
        await provider.connect({ applyMutation: apply, refresh: jest.fn() });
      }
      return {
        started,
        release,
        published,
        fetch,
        apply,
        tick: () =>
          scheduler.scheduleTask.mock.calls[0][0].fn(
            new AbortController().signal,
          ),
        close: () => lifecycle.addBeforeShutdownHook.mock.calls[0][0](),
      };
    }
    const first = await worker();
    const second = await worker();
    try {
      await first.tick();
      await first.started;
      await second.tick();
      expect(second.fetch).not.toHaveBeenCalled();

      const row = await db('ansible_pah_live_settings')
        .where({ id: 1 })
        .first();
      const settings = JSON.parse(row.document);
      settings.rows.managed.lease.expires = Date.now() - 1;
      await db('ansible_pah_live_settings')
        .where({ id: 1 })
        .update({
          document: JSON.stringify(settings),
        });
      await second.tick();
      await second.started;
      first.release.resolve([]);
      // Allow the first worker to attempt source publication with its old token.
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(first.apply).not.toHaveBeenCalled();
      second.release.resolve([]);
      await second.published;
      expect(second.apply).toHaveBeenCalledTimes(1);
    } finally {
      first.release.resolve([]);
      second.release.resolve([]);
      await first.close();
      await second.close();
      await db.destroy();
    }
  });
});
