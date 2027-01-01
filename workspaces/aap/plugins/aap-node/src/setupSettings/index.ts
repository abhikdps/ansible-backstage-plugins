import { AAP_BACKEND_PLUGIN_ID } from '@ansible/aap-common/constants';
import { createHash } from 'node:crypto';
import type { Config } from '@backstage/config';
import {
  aapConnectionPaths,
  aapFeedbackPath,
  aapLiveFeedbackPath,
  aapFeedbackSettings,
  aapSetupSettings,
  aapTlsPaths,
  type AapSetupConnection,
} from '@ansible/aap-common';
import {
  bindLiveSettings,
  booleanStartupSetting,
  InvalidSetupSettings,
  operatorLock,
  type SettingsOwnerFactory,
  type SetupProfile,
  type Values,
} from '@ansible/portal-plugin-node';
import { aapAdminSettings } from './admin';
import { automationHubBinding } from './automationHub';
import {
  canonicalBase,
  discoverOrganizations,
  organizationPolicy,
  selectOrganizations,
} from './discovery';
import { aapSyncBinding } from './sync';

const connectionId = aapSetupSettings.id;
const scopeId = 'ansible.aap-organization-scope';
const connectionFields = [
  'baseUrl',
  'token',
  'clientId',
  'clientSecret',
] as const;
const providerFields = ['host', 'clientId', 'clientSecret'];

function serviceConnection(config: Config) {
  return ['baseUrl', 'token'].map(key =>
    config.getOptionalString(`ansible.rhaap.${key}`),
  );
}

function configurationState(config: Config) {
  const environment =
    config.getOptionalString('auth.environment') ?? 'development';
  const auth = config.getOptionalConfig('auth.providers.rhaap');
  const service = serviceConnection(config);
  const complete = [
    ...service,
    ...providerFields.map(key =>
      auth?.getOptionalString(`${environment}.${key}`),
    ),
  ].every(value => value?.trim());
  if (complete) return 'complete';
  const hasOAuth = auth
    ?.keys()
    .some(key =>
      [...providerFields, 'tokenHost', 'callbackUrl'].some(field =>
        auth.has(`${key}.${field}`),
      ),
    );
  return service.some(value => value !== undefined) || hasOAuth
    ? 'partial'
    : 'empty';
}

export const aapSetupProfile: SetupProfile = {
  signInStatus: { pluginId: 'auth', path: '/rhaap/lifecycle' },
  requiredSections: [connectionId, scopeId],
  configurationState,
  permitsRemoteSetup: config =>
    Boolean(
      config.getOptionalStringArray('ansible.portal.onboarding.allowedAapUrls')
        ?.length,
    ),
  decodeLegacy: payload => ({ aap: payload }),
  legacyActionSection: connectionId,
  legacySetup(body, mode) {
    const keys = [...connectionFields, 'checkSSL', 'oauthCheckSSL'];
    const connection = Object.fromEntries(
      keys.filter(key => Object.hasOwn(body, key)).map(key => [key, body[key]]),
    );
    const selected = Array.isArray(body.organizations)
      ? body.organizations.map(id => (typeof id === 'number' ? String(id) : ''))
      : [];
    const contributions = body.contributions;
    if (
      mode === 'apply' &&
      contributions !== undefined &&
      (!contributions ||
        typeof contributions !== 'object' ||
        Array.isArray(contributions))
    ) {
      throw new InvalidSetupSettings('Expected a settings object.');
    }
    return {
      ...(mode === 'apply'
        ? (contributions as Record<string, Values> | undefined)
        : undefined),
      [connectionId]: connection,
      ...(mode === 'apply' &&
        selected.length > 0 && { [scopeId]: { selected } }),
    };
  },
  legacyDiscovery(result) {
    return {
      organizations: result.options.map(option => ({
        id: Number(option.value),
        name: option.label,
      })),
      policy: {
        ...(result.locked && {
          lockedOrgs: result.options
            .filter(option => result.selected.includes(option.value))
            .map(option => option.label.toLowerCase()),
        }),
        ...(result.single ? { multiOrgEnabled: false } : {}),
      },
    };
  },
};

function validateConnection(values: Values, localDev: boolean) {
  if (
    connectionFields.some(key => {
      const value = values[key];
      return typeof value !== 'string' || !value.trim() || value.length > 2048;
    })
  ) {
    throw new InvalidSetupSettings(
      'Enter the AAP URL, service token, OAuth client ID and OAuth client secret.',
    );
  }
  try {
    const url = new URL(values.baseUrl as string);
    const local =
      ['127.0.0.1', '::1', '[::1]'].includes(url.hostname) ||
      (!localDev && url.hostname === 'localhost');
    if (
      (url.protocol === 'https:' || (url.protocol === 'http:' && local)) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    )
      return;
  } catch {
    // Report a redacted validation error below.
  }
  throw new InvalidSetupSettings(
    'Enter a valid HTTPS AAP URL or an HTTP loopback URL, without credentials, a query or a fragment.',
  );
}

export const aapSettingsOwner: SettingsOwnerFactory = ({
  config,
  environment,
  localDev,
  field,
}) => {
  const root =
    config.has('catalog.providers.aap') ||
    !config.has('catalog.providers.rhaap')
      ? 'catalog.providers.aap'
      : 'catalog.providers.rhaap';
  const provider = `${root}.${environment}`;
  const isLocked = (path: string) => field([path]).locked;
  const tlsPaths = aapTlsPaths(environment);
  const connectionPaths = aapConnectionPaths(environment);
  const hostPath = `auth.providers.rhaap.${environment}.host`;
  const callbackUrl =
    config.getOptionalString(
      `auth.providers.rhaap.${environment}.callbackUrl`,
    ) ??
    new URL(
      '/api/auth/rhaap/handler/frame',
      config.getOptionalString('backend.baseUrl') ?? 'http://127.0.0.1:7007',
    ).href;
  const allowUnverified =
    localDev &&
    config.getOptionalBoolean(
      'ansible.portal.onboarding.allowUnverifiedAapTls',
    ) === true;
  const values: Values = {};
  const locked: Record<string, string> = {};
  for (const [key, path] of Object.entries(tlsPaths)) {
    const value = config.getOptionalBoolean(path);
    values[key] = value ?? true;
    if (value !== undefined || !allowUnverified) {
      locked[key] =
        value !== undefined
          ? operatorLock
          : 'Certificate verification is required by deployment policy';
    }
  }
  const form = {
    ...aapSetupSettings,
    title: 'Connect to AAP',
    description: 'Use the AAP gateway and OAuth application for this Portal.',
    step: { navigationLabel: 'AAP connection' },
    details: {
      title: 'OAuth callback and TLS',
      fields: Object.keys(tlsPaths),
      note: 'Register this exact callback URL in the AAP OAuth application.',
      value: callbackUrl,
    },
    action: { label: 'Check connection', provides: scopeId },
    values,
    locked,
  };
  const policy = organizationPolicy(config, environment);
  const resolve = (input: Values) => {
    validateConnection(input, localDev);
    const connection: AapSetupConnection = {
      baseUrl: input.baseUrl as string,
      token: input.token as string,
      clientId: input.clientId as string,
      clientSecret: input.clientSecret as string,
    };
    for (const key of ['checkSSL', 'oauthCheckSSL'] as const) {
      if (
        input[key] !== undefined &&
        (typeof input[key] !== 'boolean' ||
          (locked[key] && input[key] !== values[key]))
      ) {
        throw new InvalidSetupSettings(
          'The selected AAP certificate verification setting is controlled by deployment policy.',
        );
      }
      connection[key] = (input[key] ?? values[key]) as boolean;
    }
    return connection;
  };
  const fingerprint = (connection: AapSetupConnection) =>
    createHash('sha256').update(JSON.stringify(connection)).digest('base64url');
  let checked: { session: string; fingerprint: string } | undefined;
  const discover = (connection: AapSetupConnection) =>
    discoverOrganizations(
      connection,
      localDev
        ? [canonicalBase(connection.baseUrl)]
        : (config.getOptionalStringArray(
            'ansible.portal.onboarding.allowedAapUrls',
          ) ?? []),
    );

  const identitySync = aapSyncBinding(
    config,
    provider,
    isLocked,
    'orgsUsersTeams',
  );
  const templateSync = aapSyncBinding(
    config,
    provider,
    isLocked,
    'jobTemplates',
  );
  const automationHub = automationHubBinding(config);
  const feedback = booleanStartupSetting({
    settings: aapFeedbackSettings,
    name: 'enabled',
    path: aapFeedbackPath,
    defaultValue: false,
    frontend: true,
  });
  return {
    id: 'aap',
    legacyKeys: ['aap', 'identity'],
    admin: [
      aapAdminSettings(environment, localDev),
      identitySync.admin,
      templateSync.admin,
      automationHub.admin,
      bindLiveSettings(config, feedback.admin, {
        pluginId: AAP_BACKEND_PLUGIN_ID,
        path: aapLiveFeedbackPath,
      }),
    ],
    sections: [
      {
        form,
        paths: [
          hostPath,
          ...Object.values(connectionPaths).flat(),
          ...Object.values(tlsPaths),
        ].filter((path, index, all) => all.indexOf(path) === index),
        storage: {
          read: revision => revision.aap as Values | undefined,
          write: stored => ({ aap: stored }),
        },
        validate: resolve,
        prepare: input => resolve(input) as unknown as Values,
        async action(input, { session }) {
          const connection = resolve(input);
          try {
            const organizations = await discover(connection);
            checked = { session, fingerprint: fingerprint(connection) };
            const single = policy.multiOrgEnabled === false;
            const names = single
              ? policy.lockedOrgs?.slice(0, 1)
              : policy.lockedOrgs;
            return {
              options: organizations.map(org => ({
                value: String(org.id),
                label: org.name,
              })),
              selected: organizations
                .filter(org => names?.includes(org.name.toLowerCase()))
                .map(org => String(org.id)),
              single,
              locked: Boolean(names),
              requiredCount: names?.length,
              maxItems: 100,
            };
          } catch {
            throw new InvalidSetupSettings(
              localDev
                ? 'Could not list AAP organizations. Check the AAP URL, TLS certificate, and service token.'
                : 'Could not list AAP organizations. Check the approved AAP URL and service token.',
              422,
            );
          }
        },
        project(stored) {
          return [
            ...connectionFields.map(
              key => [connectionPaths[key][0], stored[key]] as const,
            ),
            [hostPath, stored.baseUrl],
            ...Object.entries(tlsPaths)
              .filter(([key]) => stored[key] !== undefined)
              .map(([key, path]) => [path, stored[key]] as const),
          ];
        },
      },
      {
        form: {
          id: scopeId,
          title: 'Select AAP organizations',
          category: 'Connections',
          description:
            'Choose which organizations the Portal will use for AAP identity and job-template sync.',
          step: { navigationLabel: 'Organizations' },
          selection: {
            label: 'Available organizations',
            emptyMessage: 'The service token has access to no organizations.',
            unavailableMessage:
              'The service token cannot access the deployment-managed organization scope.',
          },
          schema: { type: 'object', properties: {} },
          locked: {},
          values: {},
        },
        paths: [`${provider}.orgs`, `${provider}.multiOrgEnabled`],
        dependencies: [connectionId],
        storage: {
          read: revision => revision.identity as Values | undefined,
          write: stored => ({ identity: stored }),
        },
        async prepare(input, { session, draft }) {
          const connection = resolve(draft[connectionId] ?? {});
          if (
            localDev &&
            (checked?.session !== session ||
              checked.fingerprint !== fingerprint(connection))
          ) {
            throw new InvalidSetupSettings(
              'Check the connection to this AAP gateway before saving.',
              422,
            );
          }
          let available;
          try {
            available = await discover(connection);
          } catch {
            throw new InvalidSetupSettings(
              'Could not verify the selected AAP organizations.',
              422,
            );
          }
          const selected = selectOrganizations(
            (input.selected as string[] | undefined)?.map(Number),
            available,
            policy,
          );
          if (!selected) {
            throw new InvalidSetupSettings(
              'Select organizations allowed by the service token and deployment policy.',
            );
          }
          return selected;
        },
        project(stored) {
          return [
            [`${provider}.orgs`, stored.orgs],
            [`${provider}.multiOrgEnabled`, stored.multiOrgEnabled],
          ];
        },
      },
      identitySync.setup,
      templateSync.setup,
      automationHub.setup,
      feedback.setup,
    ],
  };
};

export { automationHubPolicy } from './automationHub';
