import { ConfigReader, type JsonObject } from '@backstage/config';
import type {
  SettingsAdminContext,
  SettingsOwnerContext,
  SettingsRevision,
} from '@ansible/portal-plugin-node';
import { contentManagementSettingsOwner } from './index';

const gitId = 'automation-content.git-discovery';
const ociId = 'automation-content.oci-discovery';
const gitRoot = 'catalog.providers.content.development.sync.ansibleGitContents';
const ociRoot = 'catalog.providers.automationContent';
const gitSource = { connection: 'github:github.example', name: 'engineering' };
const registry = { registry: 'approved', repositories: 'team/ee' };

function fixture({
  document = { version: 2 } as SettingsRevision,
  data = {},
  locks = {},
}: {
  document?: SettingsRevision;
  data?: JsonObject;
  locks?: Record<string, 'file' | 'environment'>;
} = {}) {
  const config = new ConfigReader({
    integrations: { github: [{ host: 'github.example' }] },
    catalog: {
      providers: {
        content: { development: {} },
        automationContent: {
          approvedRegistries: [
            {
              name: 'approved',
              url: 'https://registry.example',
              auth: { type: 'bearer', token: 'deployment-example-token' },
            },
          ],
        },
      },
    },
  });
  const effective = ConfigReader.fromConfigs([
    { context: 'base', data: config.get() },
    { context: 'test', data },
  ]);
  const field: SettingsOwnerContext['field'] = paths => {
    const source = paths.map(path => locks[path]).find(Boolean);
    return source
      ? { source, locked: true }
      : { source: 'database', locked: false };
  };
  const context: SettingsAdminContext = {
    document,
    field,
    effective: () => effective,
  };
  const owner = contentManagementSettingsOwner({
    config: effective,
    field,
    environment: 'development',
    localDev: true,
  })!;
  const [git, oci] = owner.admin!;
  return { context, git, oci, sections: owner.sections };
}

it('opens wizard selections for Day 2 and saves the same versioned records', () => {
  const document: SettingsRevision = {
    version: 2,
    aap: { baseUrl: 'https://aap.example' },
    setupContributions: {
      [gitId]: { version: 1, values: { sources: [gitSource], enabled: true } },
      [ociId]: { version: 1, values: { registries: [registry] } },
    },
  };
  const { git, oci, context, sections } = fixture({ document });
  expect(git.read(context)).toMatchObject({
    values: { sources: [gitSource], enabled: true },
    fields: {
      sources: {
        source: 'database',
        locked: false,
        options: [{ value: gitSource.connection }],
      },
    },
  });
  expect(oci.read(context)).toMatchObject({
    values: { registries: [registry] },
    fields: {
      registries: {
        source: 'database',
        options: [{ value: registry.registry }],
      },
    },
  });
  expect(JSON.stringify(oci.read(context))).not.toContain(
    'deployment-example-token',
  );

  const updated = git.update(context, { frequency: 90, timeout: 15 });
  expect(updated).toEqual({
    ...document,
    setupContributions: {
      ...document.setupContributions,
      [gitId]: {
        version: 1,
        values: {
          sources: [gitSource],
          enabled: true,
          frequency: 90,
          timeout: 15,
        },
      },
    },
  });
  const gitValues = updated.setupContributions![gitId].values;
  expect(
    sections.find(section => section.form.id === gitId)!.project(gitValues),
  ).toContainEqual([
    `${gitRoot}.schedule`,
    { frequency: { minutes: 90 }, timeout: { minutes: 15 } },
  ]);
  expect(
    git.update(
      { ...context, document: updated },
      { frequency: null, timeout: null },
    ),
  ).toEqual(document);
});

it('validates complete Git edits and supports removing the last source when discovery is disabled', () => {
  const { git, context, sections } = fixture({
    document: {
      version: 2,
      setupContributions: {
        [gitId]: {
          version: 1,
          values: { enabled: true, sources: [gitSource] },
        },
      },
    },
  });
  expect(() => git.update(context, { sources: [] })).toThrow(
    'Add a Git source',
  );
  expect(() =>
    git.update(context, { sources: [{ ...gitSource, crawlDepth: 21 }] }),
  ).toThrow('numeric limits');
  expect(() =>
    git.update(context, {
      sources: [{ ...gitSource, connection: 'github:unapproved.example' }],
    }),
  ).toThrow('approved selections');
  expect(() => git.update(context, { frequency: 10, timeout: 11 })).toThrow(
    'timeout no greater',
  );
  const saved = git.update(context, { enabled: false, sources: [] });
  expect(
    sections
      .find(section => section.form.id === gitId)!
      .project(saved.setupContributions![gitId].values),
  ).toEqual([
    [`${gitRoot}.enabled`, false],
    [`${gitRoot}.providers`, {}],
  ]);
});

it('persists an empty OCI list and rejects unapproved and malformed nested fields', () => {
  const { oci, context, sections } = fixture({
    document: {
      version: 2,
      setupContributions: {
        [ociId]: { version: 1, values: { registries: [registry] } },
      },
    },
  });
  expect(() =>
    oci.update(context, { registries: [registry, registry] }),
  ).toThrow('at most once');
  expect(() =>
    oci.update(context, {
      registries: [{ registry: 'unapproved', repositories: 'team/ee' }],
    }),
  ).toThrow('approved selections');
  expect(() =>
    oci.update(context, {
      registries: [
        { ...registry, repositoryTags: [{ repository: 'team/ee' }] },
      ],
    }),
  ).toThrow('required fields');
  expect(() =>
    oci.update(context, {
      registries: [{ ...registry, url: 'https://unapproved.example' }],
    }),
  ).toThrow('approved selections');
  const saved = oci.update(context, { registries: [] });
  expect(
    sections
      .find(section => section.form.id === ociId)!
      .project(saved.setupContributions![ociId].values),
  ).toEqual([[`${ociRoot}.registries`, []]]);
});

it('honors deployment locks and keeps an unsupported saved section read-only', () => {
  const { git, oci, context } = fixture({
    locks: {
      [`${gitRoot}.enabled`]: 'environment',
      [`${ociRoot}.registries`]: 'file',
    },
    document: {
      version: 2,
      setupContributions: {
        [gitId]: { version: 2, values: { enabled: true } },
      },
    },
  });
  expect(git.read(context).fields.sources).toMatchObject({ locked: true });
  expect(() => git.update(context, { sources: [gitSource] })).toThrow(
    'newer version',
  );
  expect(oci.read(context).fields.registries).toMatchObject({
    source: 'file',
    locked: true,
  });
  expect(() => oci.update(context, { registries: [registry] })).toThrow(
    'editable discovery settings',
  );
});
