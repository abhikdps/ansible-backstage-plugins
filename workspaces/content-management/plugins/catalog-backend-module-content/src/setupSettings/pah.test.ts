import {
  ConfigReader,
  type JsonObject,
  type JsonValue,
} from '@backstage/config';
import type {
  SettingsAdminContext,
  SettingsRevision,
} from '@ansible/portal-plugin-node';
import { runWithCatalogProvidersConfigRoot } from '../catalogProviderConfig';
import { readPahProviderConfigs } from '../pah/config';
import { pahBinding } from './pah';

const inherited = { name: 'validated' };
const overridden = { name: 'published', frequency: 35, timeout: 5 };
const before: SettingsRevision = {
  version: 2,
  pah: [inherited, overridden],
  pahDefaultSchedule: { frequency: 60, timeout: 10 },
  setupContributions: {
    'automation-content.git-discovery': {
      version: 1,
      values: { enabled: false },
    },
  },
};

function fixture({
  document = before,
  rootName = 'content',
  providers = {},
  locks = {},
}: {
  document?: SettingsRevision;
  rootName?: 'content' | 'rhaap';
  providers?: JsonObject;
  locks?: Record<string, 'file' | 'environment'>;
} = {}) {
  const root = `catalog.providers.${rootName}`;
  const sync = `${root}.development.sync.pahCollections`;
  const config = {
    ansible: {
      rhaap: { baseUrl: 'https://aap.example.test', token: 'fixture-token' },
    },
    catalog: { providers: { [rootName]: { development: {}, ...providers } } },
  };
  const field: SettingsAdminContext['field'] = paths => {
    const source = paths.map(path => locks[path]).find(Boolean);
    return source
      ? { locked: true, source }
      : { locked: false, source: 'database' };
  };
  const { setup, admin } = pahBinding(
    new ConfigReader(config),
    root,
    'development',
    key => field([key]).locked,
  );
  function effective(revision: SettingsRevision) {
    const inputs = setup
      .project(setup.storage!.read(revision) ?? {})
      .map(([path, value]): { context: string; data: JsonObject } => {
        const [namespace, ...keys] = path.split('.');
        return {
          context: 'revision',
          data: {
            [namespace]: keys.reduceRight<JsonValue>(
              (child, name) => ({ [name]: child }),
              value as JsonValue,
            ),
          },
        };
      });
    return ConfigReader.fromConfigs([
      ...inputs,
      { context: 'deployment', data: config },
    ]);
  }
  const context: SettingsAdminContext = { document, effective, field };
  const readProviders = (revision: SettingsRevision) =>
    runWithCatalogProvidersConfigRoot(root, () =>
      readPahProviderConfigs(effective(revision)),
    );
  return { admin, context, sync, readProviders };
}

it.each(['content', 'rhaap'] as const)(
  'keeps the %s storage and distinguishes inherited schedules from repository overrides',
  rootName => {
    const { admin, context, readProviders } = fixture({ rootName });
    expect(admin.read(context).values).toMatchObject({
      enabled: true,
      frequency: 60,
      timeout: 10,
      repositories: [{ ...inherited, frequency: 60, timeout: 10 }, overridden],
      repositorySettings: [inherited, overridden],
    });

    const updated = admin.update(context, {
      frequency: 75,
      timeout: 12,
      repositories: [
        inherited,
        { name: overridden.name },
        { name: 'certified', frequency: 27, timeout: 6 },
      ],
    });
    expect(updated.setupContributions).toEqual(before.setupContributions);
    expect(updated.pahDefaultSchedule).toEqual({ frequency: 75, timeout: 12 });
    expect(updated.pah).toEqual([
      inherited,
      { name: overridden.name },
      { name: 'certified', frequency: 27, timeout: 6 },
    ]);
    expect(readProviders(updated)[0].pahRepositories).toEqual([
      {
        name: 'validated',
        schedule: { frequency: { minutes: 75 }, timeout: { minutes: 12 } },
      },
      {
        name: 'published',
        schedule: { frequency: { minutes: 75 }, timeout: { minutes: 12 } },
      },
      {
        name: 'certified',
        schedule: { frequency: { minutes: 27 }, timeout: { minutes: 6 } },
      },
    ]);
  },
);

it('preserves the legacy one-row operation, including older lists larger than the wizard limit', () => {
  const repositories = Array.from({ length: 32 }, (_, index) => ({
    name: `repository-${index}`,
  }));
  const { admin, context } = fixture({
    document: { ...before, pah: repositories },
  });
  const edited = { name: 'added', frequency: 21, timeout: 4 };
  expect(admin.update(context, edited)).toEqual({
    ...before,
    pah: [...repositories, edited],
  });
});

it('requires disabling the sync in the same save to clear its last repository', () => {
  const { admin, context, readProviders } = fixture();
  expect(() => admin.update(context, { repositories: [] })).toThrow(
    'Turn off sync',
  );
  const updated = admin.update(context, { enabled: false, repositories: [] });
  expect(updated).toMatchObject({ pahSyncEnabled: false, pah: [] });
  expect(readProviders(updated)).toEqual([]);
  const disabled = admin.update(context, { enabled: false });
  expect(disabled.pah).toEqual(before.pah);
});

it('keeps deployment-owned lists, schedules and enablement independent and read-only', () => {
  const path = 'catalog.providers.content.development.sync.pahCollections';
  const { admin, context, readProviders } = fixture({
    locks: {
      [`${path}.enabled`]: 'environment',
      [`${path}.repositories`]: 'file',
      [`${path}.schedule`]: 'file',
    },
    providers: {
      development: {
        sync: {
          pahCollections: {
            enabled: true,
            schedule: { frequency: { minutes: 90 }, timeout: { minutes: 5 } },
            repositories: [
              {
                name: 'operator',
                schedule: {
                  frequency: { cron: '0 * * * *' },
                  timeout: { minutes: 5 },
                },
              },
            ],
          },
        },
      },
    },
  });
  expect(admin.read(context)).toMatchObject({
    values: {
      enabled: true,
      frequency: 90,
      repositorySettings: [{ name: 'operator', deploymentSchedule: true }],
    },
    fields: {
      enabled: { source: 'environment', locked: true },
      frequency: { source: 'file', locked: true },
      repositories: { source: 'file', locked: true },
    },
  });
  expect(() => admin.update(context, { enabled: false })).toThrow(
    'locked fields',
  );
  expect(() => admin.update(context, { frequency: 30 })).toThrow(
    'locked fields',
  );
  expect(() => admin.update(context, { repositories: [] })).toThrow(
    'locked fields',
  );
  expect(readProviders(context.document)[0].pahRepositories[0].name).toBe(
    'operator',
  );
});

const production = {
  sync: {
    pahCollections: {
      repositories: [{ name: 'operator' }],
      schedule: { frequency: { minutes: 30 }, timeout: { minutes: 5 } },
    },
  },
};

it('rejects deactivation that would activate another environment', () => {
  const { admin, context, readProviders } = fixture({
    providers: { production },
  });
  expect(readProviders(context.document).map(provider => provider.id)).toEqual([
    'development',
    'production',
  ]);
  expect(() =>
    admin.update(context, { enabled: false, repositories: [] }),
  ).toThrow('would activate a different environment');
});

it('keeps the section read-only when another environment is already selected', () => {
  const { admin, context } = fixture({
    document: { ...before, pahSyncEnabled: false },
    providers: { production },
  });
  const { fields } = admin.read(context);
  expect(fields.enabled).toMatchObject({
    locked: true,
    reason: expect.stringContaining('Another environment'),
  });
  expect(fields.repositories.locked).toBe(true);
  expect(() => admin.update(context, { enabled: true })).toThrow(
    'Another environment',
  );
});

it('rejects invalid schedules and duplicate repository names', () => {
  const { admin, context } = fixture();
  expect(() => admin.update(context, { timeout: 100 })).toThrow(
    'timeout no greater',
  );
  expect(() =>
    admin.update(context, { repositories: [inherited, inherited] }),
  ).toThrow('unique PAH');
  expect(() =>
    admin.update(context, { repositories: [{ ...inherited, frequency: 30 }] }),
  ).toThrow('both fields');
});
