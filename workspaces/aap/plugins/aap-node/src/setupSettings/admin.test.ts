import { ConfigReader } from '@backstage/config';
import type {
  SettingsAdminContext,
  SettingsRevision,
} from '@ansible/portal-plugin-node';
import { aapAdminSettings } from './admin';
import { discoverOrganizations } from './discovery';

jest.mock('./discovery', () => ({
  ...jest.requireActual('./discovery'),
  discoverOrganizations: jest.fn(),
}));

const discover = jest.mocked(discoverOrganizations);
const saved = {
  baseUrl: 'https://aap.example.test',
  token: 'fixture-service',
  clientId: 'fixture-client',
  clientSecret: 'fixture-secret',
};

function setup({
  legacy = {},
  locks = {},
  supervised = false,
}: {
  legacy?: { checkSSL?: boolean; oauthCheckSSL?: boolean };
  locks?: Record<string, 'file' | 'environment'>;
  supervised?: boolean;
} = {}) {
  const identity = { orgs: ['Engineering'], multiOrgEnabled: false };
  const document: SettingsRevision = {
    version: 2,
    aap: { ...saved, ...legacy },
    identity,
  };
  const context: SettingsAdminContext = {
    document,
    effective(revision) {
      const {
        baseUrl,
        token,
        clientId,
        clientSecret,
        checkSSL,
        oauthCheckSSL,
      } = revision.aap as typeof saved & typeof legacy;
      return new ConfigReader({
        ansible: {
          rhaap: { baseUrl, token, checkSSL },
          portal: { onboarding: { allowedAapUrls: [saved.baseUrl] } },
        },
        auth: {
          providers: {
            rhaap: {
              development: { clientId, clientSecret, checkSSL: oauthCheckSSL },
            },
          },
        },
        catalog: { providers: { aap: { development: identity } } },
      });
    },
    field(paths) {
      const source = paths.map(path => locks[path]).find(Boolean);
      return source
        ? { source, locked: true }
        : { source: 'database', locked: false };
    },
  };
  return { context, settings: aapAdminSettings('development', supervised) };
}

beforeEach(() => {
  discover.mockReset();
  discover.mockResolvedValue([{ id: 12, name: 'Engineering' }]);
});

it('defaults to verification and preserves existing revisions and redacted secrets', () => {
  const { settings, context } = setup();
  const read = settings.read(context);
  expect(read.values).toMatchObject({ checkSSL: true, oauthCheckSSL: true });
  expect(read.fields.checkSSL).toMatchObject({
    source: 'default',
    locked: true,
  });
  expect(read.values).not.toHaveProperty('token');
  expect(read.values).not.toHaveProperty('clientSecret');
  expect(settings.update(context, { checkSSL: true })).toEqual(
    context.document,
  );
  expect(() => settings.update(context, { checkSSL: false })).toThrow(
    'Enable certificate verification',
  );
  expect(() => settings.update(context, { oauthCheckSSL: false })).toThrow(
    'Enable certificate verification',
  );
});

it.each([
  ['file', 'ansible.rhaap.checkSSL', 'checkSSL'],
  ['environment', 'auth.providers.rhaap.development.checkSSL', 'oauthCheckSSL'],
] as const)('keeps %s-owned TLS read-only', (source, path, name) => {
  const { settings, context } = setup({ locks: { [path]: source } });
  expect(settings.read(context).fields[name]).toMatchObject({
    source,
    locked: true,
  });
  expect(() => settings.update(context, { [name]: true })).toThrow(
    'deployment configuration',
  );
});

it.each([false, true])(
  'checks the proposed verified API connection before activation (supervised %s)',
  async supervised => {
    const { settings, context } = setup({
      legacy: { checkSSL: false },
      supervised,
    });
    expect(settings.read(context).fields.checkSSL.locked).toBe(false);
    const patch = { checkSSL: true };
    const next = settings.update(context, patch);
    expect(next).toEqual({
      ...context.document,
      aap: { ...saved, checkSSL: true },
    });
    await settings.validateChange!(context, next, patch);
    expect(discover).toHaveBeenCalledWith(
      expect.objectContaining({ checkSSL: true, token: saved.token }),
      [saved.baseUrl],
    );
    await expect(
      settings.automaticRestart!(context, next, patch),
    ).resolves.toEqual({
      mode: 'automatic-restart',
      requiresSignIn: true,
    });
    discover.mockRejectedValueOnce(new Error('certificate failure'));
    await expect(
      settings.validateChange!(context, next, patch),
    ).rejects.toThrow('TLS certificate');
  },
);

it('requires a handoff for OAuth verification without changing the API check', async () => {
  const { settings, context } = setup({ legacy: { oauthCheckSSL: false } });
  const patch = { oauthCheckSSL: true };
  const next = settings.update(context, patch);
  expect(next.aap).toEqual({ ...saved, oauthCheckSSL: true });
  await settings.validateChange!(context, next, patch);
  expect(discover).not.toHaveBeenCalled();
  await expect(
    settings.automaticRestart!(context, next, patch),
  ).resolves.toMatchObject({ requiresSignIn: true });
});

it('rejects a candidate that omits an organization even when the certificate is trusted', async () => {
  const { settings, context } = setup();
  discover.mockResolvedValueOnce([{ id: 99, name: 'Other' }]);
  const patch = { token: 'fixture-rotated-service' };
  const next = settings.update(context, patch);
  await expect(settings.validateChange!(context, next, patch)).rejects.toThrow(
    'selected organizations',
  );
});
