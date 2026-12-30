import type { PortalSettingsRegistration } from '@ansible/portal-plugin-node';
import { settingsOwners } from './owners';

const form = {
  id: 'fixture.settings',
  title: 'Fixture settings',
  category: 'Test',
  schema: { type: 'object' as const, properties: {} },
  values: {},
  locked: {},
};

function registration(path: string, output = path): PortalSettingsRegistration {
  return {
    owners: [
      () => ({
        id: 'fixture',
        sections: [
          {
            form,
            paths: [path],
            project: () => [[output, true]],
          },
        ],
      }),
    ],
  };
}

it('keeps deployment settings outside contributed config ownership', () => {
  expect(() =>
    settingsOwners([], 'development', registration('backend.baseUrl')),
  ).toThrow('overlapping or invalid configuration paths');
});

it('enforces each contributor’s declared config destinations', () => {
  const owners = settingsOwners(
    [],
    'development',
    registration('ansible.fixture.enabled', 'ansible.other.enabled'),
  );
  expect(() =>
    owners.project({
      version: 2,
      setupContributions: {
        [form.id]: { version: 1, values: { enabled: true } },
      },
    }),
  ).toThrow('outside its declared configuration paths');
});

it.each([
  [
    'https://example.com/editor',
    { ansible: { fixture: { link: 'https://example.com/editor' } } },
  ],
  ['https://user:password@example.com', {}],
  ['https://example.com/?credential=value', {}],
  ['http://example.com', {}],
])('limits typed public URL projections for %s', (value, expected) => {
  const owners = settingsOwners([], 'development', {
    owners: [
      () => ({
        id: 'fixture',
        sections: [
          {
            form,
            paths: ['ansible.fixture.link', 'ansible.fixture.privateString'],
            frontendPaths: [
              { path: 'ansible.fixture.link', type: 'https-url' },
              'ansible.fixture.privateString',
            ],
            project: () => [
              ['ansible.fixture.link', value],
              ['ansible.fixture.privateString', 'private-string'],
            ],
          },
        ],
      }),
    ],
  });
  const document = {
    version: 2 as const,
    setupContributions: {
      [form.id]: { version: 1, values: { enabled: true } },
    },
  };
  expect(owners.projectFrontend(document)).toEqual(expected);
});

it('applies environment and file precedence to a contributed public URL', () => {
  const path = 'ansible.fixture.link';
  const file = {
    context: 'app-config.yaml',
    data: { ansible: { fixture: { link: 'https://file.example' } } },
  };
  const environment = {
    context: 'env',
    data: { ansible: { fixture: { link: 'https://environment.example' } } },
  };
  const declaration: PortalSettingsRegistration = {
    owners: [
      () => ({
        id: 'fixture',
        sections: [
          {
            form,
            paths: [path],
            frontendPaths: [{ path, type: 'https-url' }],
            project: () => [[path, 'https://saved.example']],
          },
        ],
      }),
    ],
  };
  const document = {
    version: 2 as const,
    setupContributions: {
      [form.id]: { version: 1, values: { enabled: true } },
    },
  };
  const fileOnly = settingsOwners([file], 'development', declaration);
  expect(fileOnly.effective(document).getString(path)).toBe(
    'https://file.example',
  );
  expect(fileOnly.field([path])).toEqual({ source: 'file', locked: true });
  expect(fileOnly.projectFrontend(document)).toEqual({});

  const withEnvironment = settingsOwners(
    [file, environment],
    'development',
    declaration,
  );
  expect(withEnvironment.effective(document).getString(path)).toBe(
    'https://environment.example',
  );
  expect(withEnvironment.field([path])).toEqual({
    source: 'environment',
    locked: true,
  });
  expect(withEnvironment.projectFrontend(document)).toEqual({});
});
