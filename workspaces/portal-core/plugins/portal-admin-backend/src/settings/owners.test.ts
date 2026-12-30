import { ConfigReader } from '@backstage/config';
import {
  aapAutomationHubSettings,
  aapFeedbackSettings,
} from '@ansible/aap-common';
import { aapSettingsOwner } from '@ansible/aap-node/setupSettings';
import type { PortalSettingsRegistration } from '@ansible/portal-plugin-node';
import { setupForms } from '../setup/contributions';
import { settingsOwners } from './owners';

const form = {
  id: 'fixture.settings',
  title: 'Fixture settings',
  category: 'Test',
  schema: { type: 'object' as const, properties: {} },
  values: {},
  locked: {},
};

const aapRegistration = { owners: [aapSettingsOwner] };
const hubPolicy = {
  ansible: {
    automationHubSettings: {
      approvedEndpoints: [
        { id: 'team', label: 'Team Hub', url: 'https://hub.example.test/ui' },
      ],
    },
  },
};

it('keeps Day 2 AAP controls out of setup and projects only the approved public shortcut and feedback switch', () => {
  const source = { context: 'app-config.yaml', data: hubPolicy };
  const forms = setupForms(
    new ConfigReader(hubPolicy),
    'development',
    true,
    aapRegistration,
  );
  const owners = settingsOwners([source], 'development', aapRegistration);
  const hub = owners.admin.get(aapAutomationHubSettings.saveOperationId)!;
  const feedback = owners.admin.get(aapFeedbackSettings.saveOperationId)!;
  const initial = { version: 2 as const, aap: { clientId: 'prior-client' } };
  const context = {
    document: initial,
    effective: owners.effective,
    field: owners.field,
  };
  for (const binding of [hub, feedback]) {
    expect(forms.sections.map(section => section.id)).not.toContain(
      binding.settings.id,
    );
    expect(() =>
      forms.validateDraft({ [binding.settings.id]: { enabled: true } }),
    ).toThrow('unavailable');
    expect(binding.automaticRestart).toBeUndefined();
  }
  expect(hub.read(context).values).toEqual({ endpoint: 'red-hat-default' });
  expect(feedback.read(context).values).toEqual({ enabled: false });
  expect(() =>
    owners.updateAdmin(hub, initial, {
      endpoint:
        hubPolicy.ansible.automationHubSettings.approvedEndpoints[0].url,
    }),
  ).toThrow('approved');
  expect(() =>
    owners.updateAdmin(hub, initial, { endpoint: 'unknown' }),
  ).toThrow('approved');
  expect(() =>
    owners.updateAdmin(feedback, initial, { enabled: 'true' }),
  ).toThrow('boolean');
  expect(owners.updateAdmin(feedback, initial, { enabled: false })).toBe(
    initial,
  );

  const selected = owners.updateAdmin(hub, initial, { endpoint: 'team' });
  const updated = owners.updateAdmin(feedback, selected, { enabled: true });
  expect(updated.aap).toEqual(initial.aap);
  expect(updated.setupContributions?.[hub.settings.id]?.values).toEqual({
    endpoint: 'team',
  });
  expect(owners.projectFrontend(updated)).toEqual({
    ansible: {
      automationHub: { baseUrl: 'https://hub.example.test/ui' },
      feedback: { enabled: true },
    },
  });
  const reset = owners.updateAdmin(hub, updated, {
    endpoint: 'red-hat-default',
  });
  expect(owners.projectFrontend(reset)).toEqual({
    ansible: { feedback: { enabled: true } },
  });

  const onInactive = jest.fn();
  const withoutApproval = settingsOwners([], 'development', aapRegistration);
  const projected = withoutApproval.project(updated, onInactive).data;
  expect(projected).toMatchObject({ ansible: { feedback: { enabled: true } } });
  expect(projected).not.toHaveProperty('ansible.automationHub');
  expect(onInactive).toHaveBeenCalledWith(hub.settings.id);
});

it.each(['app-config.yaml', 'env'])(
  'locks the Automation Hub and feedback settings declared by %s',
  context => {
    const owners = settingsOwners(
      [
        {
          context,
          data: {
            ansible: {
              automationHub: { baseUrl: 'https://operator.example.test' },
              feedback: { enabled: true },
            },
          },
        },
      ],
      'development',
      aapRegistration,
    );
    const document = { version: 2 as const };
    for (const [settings, patch] of [
      [aapAutomationHubSettings, { endpoint: 'red-hat-default' }],
      [aapFeedbackSettings, { enabled: false }],
    ] as const) {
      const binding = owners.admin.get(settings.saveOperationId)!;
      const state = binding.read({
        document,
        field: owners.field,
        effective: owners.effective,
      });
      expect(Object.values(state.fields)).toEqual([
        expect.objectContaining({
          source: context === 'env' ? 'environment' : 'file',
          locked: true,
        }),
      ]);
      expect(() => owners.updateAdmin(binding, document, patch)).toThrow(
        'deployment',
      );
    }
  },
);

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
