import { ConfigReader } from '@backstage/config';
import type {
  SettingsAdminContext,
  SettingsRevision,
} from '@ansible/portal-plugin-node';
import { getDevspacesUrlFromAnsibleConfig } from './actions/utils/config';
import { contentDevelopmentSettingsOwner } from './setupSettings';

const path = 'ansible.ee.usePopupOAuth';
const authoringId = 'content-development.authoring';
const publishingId = 'content-development.ee-publishing';

function context(enabled: boolean, locked = false) {
  return {
    config: new ConfigReader({
      ansible: { 'content-development': { enabled } },
    }),
    environment: 'development',
    localDev: true,
    field: () => ({
      source: locked ? ('file' as const) : ('database' as const),
      locked,
    }),
  };
}

it('contributes the existing publishing config as a frontend-safe setting', () => {
  const [binding] = contentDevelopmentSettingsOwner(context(true))!.sections;
  expect(binding.form.schema.properties.usePopupOAuth.type).toBe('boolean');
  expect(binding.form.locked).toEqual({});
  expect(binding.frontendPaths).toEqual([path]);
  expect(binding.project({ usePopupOAuth: true })).toEqual([[path, true]]);
});

it('omits the section when disabled and respects deployment-owned config', () => {
  expect(contentDevelopmentSettingsOwner(context(false))).toBeUndefined();
  const [binding] = contentDevelopmentSettingsOwner(
    context(true, true),
  )!.sections;
  expect(binding.form.locked).toHaveProperty('usePopupOAuth');
});

const devSpaces = {
  id: 'team',
  label: 'Team Dev Spaces',
  url: 'https://devspaces.example/editor',
};
const approvedConfig = (url = devSpaces.url) =>
  new ConfigReader({
    ansible: {
      'content-development': {
        approvedDevSpacesEndpoints: [{ ...devSpaces, url }],
      },
      creatorService: { baseUrl: 'creator.private.example', port: '5000' },
    },
  });

it('stores an approved ID and projects the URL used for Scaffolder repository links', () => {
  const config = approvedConfig();
  const owner = contentDevelopmentSettingsOwner({ ...context(true), config })!;
  const authoring = owner.sections[1];
  const admin = owner.admin![1];
  const previous: SettingsRevision = {
    version: 2,
    setupContributions: {
      [publishingId]: { version: 1, values: { usePopupOAuth: true } },
      'future.optional': { version: 2, values: { example: true } },
    },
  };
  const adminContext: SettingsAdminContext = {
    document: previous,
    effective: () => config,
    field: context(true).field,
  };
  const saved = admin.update(adminContext, { devSpacesEndpoint: 'team' });
  expect(saved.setupContributions).toEqual({
    ...previous.setupContributions,
    [authoringId]: { version: 1, values: { devSpacesEndpoint: 'team' } },
  });
  const [[key, url]] = authoring.project(
    saved.setupContributions![authoringId].values,
  );
  expect(key).toBe('ansible.devSpaces.baseUrl');
  expect(
    getDevspacesUrlFromAnsibleConfig(
      new ConfigReader({ ansible: { devSpaces: { baseUrl: String(url) } } }),
      'git.example',
      'team',
      'playbooks',
    ),
  ).toBe('https://devspaces.example/editor#https://git.example/team/playbooks');
  expect(() =>
    admin.update(adminContext, { devSpacesEndpoint: devSpaces.url }),
  ).toThrow('Select an approved Dev Spaces endpoint');
  expect(() => authoring.project({ devSpacesEndpoint: 'revoked' })).toThrow(
    'Select an approved Dev Spaces endpoint',
  );
});

it('updates an existing publishing revision without changing its wire format', () => {
  const config = new ConfigReader({ ansible: { ee: { usePopupOAuth: true } } });
  const owner = contentDevelopmentSettingsOwner(context(true))!;
  const admin = owner.admin![0];
  const adminContext: SettingsAdminContext = {
    document: {
      version: 2,
      setupContributions: {
        [publishingId]: { version: 1, values: { usePopupOAuth: true } },
      },
    },
    effective: () => config,
    field: context(true).field,
  };
  expect(admin.read(adminContext).values).toEqual({ usePopupOAuth: true });
  expect(admin.update(adminContext, { usePopupOAuth: false })).toEqual({
    version: 2,
    setupContributions: {
      [publishingId]: { version: 1, values: { usePopupOAuth: false } },
    },
  });
});

it.each(['file', 'environment'] as const)(
  'keeps deployment-owned settings read-only with source %s and returns only Creator Service status',
  source => {
    const config = approvedConfig();
    const field = () => ({ source, locked: true });
    const owner = contentDevelopmentSettingsOwner({
      ...context(true),
      config,
      field,
    })!;
    const adminContext: SettingsAdminContext = {
      document: { version: 2 },
      effective: () => config,
      field,
    };
    const [publishing, authoring] = owner.admin!;
    expect(owner.sections[1].form.locked).toHaveProperty('devSpacesEndpoint');
    expect(authoring.read(adminContext)).toMatchObject({
      values: { creatorServiceStatus: 'Configured' },
      fields: {
        devSpacesEndpoint: { source, locked: true },
        creatorServiceStatus: { source, locked: true },
      },
    });
    expect(JSON.stringify(authoring.read(adminContext))).not.toContain(
      'creator.private.example',
    );
    expect(() =>
      authoring.update(adminContext, { devSpacesEndpoint: 'team' }),
    ).toThrow('Only the Dev Spaces selection can be edited');
    expect(() =>
      publishing.update(adminContext, { usePopupOAuth: true }),
    ).toThrow('preference must be editable');
  },
);

it.each([
  'http://devspaces.example',
  'https://user:pass@devspaces.example',
  'https://devspaces.example/?',
  'https://devspaces.example/#',
])('rejects unsafe approval %s without echoing the URL', unsafe => {
  expect(() =>
    contentDevelopmentSettingsOwner({
      ...context(true),
      config: approvedConfig(unsafe),
    }),
  ).toThrow('Dev Spaces approvals require unique IDs and HTTPS URLs');
});
