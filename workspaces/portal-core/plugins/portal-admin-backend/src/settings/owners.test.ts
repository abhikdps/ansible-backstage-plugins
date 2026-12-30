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
