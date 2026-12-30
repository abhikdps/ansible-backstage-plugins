import type { Config } from '@backstage/config';
import {
  aapConnectionPaths,
  aapConnectionSettings,
  aapTlsPaths,
  validAapConnection,
  type AapConnectionValues,
  type AapSetupConnection,
} from '@ansible/aap-common';
import type { AdminSettingsState } from '@ansible/portal-extension-common';
import {
  InvalidSetupSettings,
  operatorLock,
  type SettingsAdminBinding,
} from '@ansible/portal-plugin-node';
import {
  canonicalBase,
  discoverOrganizations,
  organizationPolicy,
} from './discovery';

const secretFields = new Set(['token', 'clientSecret']);

export function aapAdminSettings(
  environment: string,
  localDev: boolean,
): SettingsAdminBinding {
  const paths = aapConnectionPaths(environment);
  const tls = Object.entries(aapTlsPaths(environment)) as [
    'checkSSL' | 'oauthCheckSSL',
    string,
  ][];
  const tlsPaths = new Map<string, string>(tls);

  function readEffectiveAap(config: Config): AapSetupConnection {
    return {
      baseUrl: config.getOptionalString(paths.baseUrl[0]) ?? '',
      token: config.getOptionalString(paths.token[0]) ?? '',
      clientId: config.getOptionalString(paths.clientId[0]) ?? '',
      clientSecret: config.getOptionalString(paths.clientSecret[0]) ?? '',
      ...Object.fromEntries(
        tls.map(([name, path]) => [
          name,
          config.getOptionalBoolean(path) ?? true,
        ]),
      ),
    };
  }

  return {
    settings: aapConnectionSettings,
    headless: {
      fields: ['baseUrl', 'clientId', 'checkSSL', 'oauthCheckSSL'],
      secretFields: [...secretFields],
    },
    read({ document, effective, field }) {
      const config = effective(document);
      const fields: AdminSettingsState['fields'] = {};
      const values: Record<string, unknown> = {};
      for (const [name, configPaths] of Object.entries(paths)) {
        const source = field(configPaths);
        const value = config.getOptionalString(configPaths[0]);
        if (secretFields.has(name)) {
          source.secretPresent = Boolean(value);
        } else {
          values[name] = value;
        }
        fields[name] = source;
      }
      for (const [name, path] of tls) {
        const source = field([path]);
        const value = config.getOptionalBoolean(path);
        values[name] = value ?? true;
        fields[name] = {
          source:
            value === undefined && !source.locked ? 'default' : source.source,
          locked: source.locked || values[name] === true,
          reason: source.locked ? operatorLock : undefined,
        };
      }
      return { values, fields };
    },
    update({ document, effective, field }, patch) {
      const aap = { ...(document.aap as AapSetupConnection) };
      const current = effective(document);
      for (const [name, value] of Object.entries(patch)) {
        const path = tlsPaths.get(name);
        if (path) {
          if (field([path]).locked)
            throw new InvalidSetupSettings(operatorLock);
          if (value !== true)
            throw new InvalidSetupSettings(
              'Enable certificate verification to change this setting.',
            );
          if (current.getOptionalBoolean(path) === false)
            aap[name as 'checkSSL' | 'oauthCheckSSL'] = true;
          continue;
        }
        if (!Object.hasOwn(paths, name) || typeof value !== 'string') {
          throw new InvalidSetupSettings(
            'Unknown AAP setting or invalid value.',
          );
        }
        const key = name as keyof AapConnectionValues;
        if (secretFields.has(key) && !value.trim()) continue;
        if (field(paths[key]).locked) {
          throw new InvalidSetupSettings(
            'Operator configuration owns one or more submitted fields.',
          );
        }
        aap[key] = value;
      }
      const updated = { ...document, aap };
      if (!validAapConnection(readEffectiveAap(effective(updated)))) {
        throw new InvalidSetupSettings(
          'Enter a valid AAP URL and complete connection credentials.',
        );
      }
      return updated;
    },
    async validateChange({ document, effective }, updated, patch) {
      const current = readEffectiveAap(effective(document));
      const config = effective(updated);
      const candidate = readEffectiveAap(config);
      const gatewayChanged =
        !validAapConnection(current) ||
        canonicalBase(current.baseUrl) !== canonicalBase(candidate.baseUrl);
      if (
        gatewayChanged &&
        ![patch.token, patch.clientSecret].every(
          value => typeof value === 'string' && value.trim(),
        )
      ) {
        throw new InvalidSetupSettings(
          'Enter the service token and OAuth client secret for the new AAP gateway.',
        );
      }

      if (
        !gatewayChanged &&
        current.token === candidate.token &&
        current.checkSSL === candidate.checkSSL
      )
        return;

      const allowedUrls = config.getOptionalStringArray(
        'ansible.portal.onboarding.allowedAapUrls',
      );
      const defaultTargets =
        localDev || !gatewayChanged ? [candidate.baseUrl] : [];
      const admitted = allowedUrls?.length ? allowedUrls : defaultTargets;
      const policy = organizationPolicy(config, environment);
      let available;
      try {
        available = await discoverOrganizations(
          { ...candidate, checkSSL: true },
          admitted,
        );
      } catch {
        throw new InvalidSetupSettings(
          'Could not list AAP organizations. Check the approved AAP URL, TLS certificate, and service token.',
        );
      }
      const selected = policy.multiOrgEnabled
        ? policy.lockedOrgs
        : policy.lockedOrgs?.slice(0, 1);
      const names = new Set(available.map(org => org.name.toLowerCase()));
      if (selected?.some(name => !names.has(name))) {
        throw new InvalidSetupSettings(
          'The new AAP connection does not have access to the Portal’s selected organizations.',
        );
      }
    },
    async automaticRestart({ document, effective }, updated) {
      const current = readEffectiveAap(effective(document));
      const candidate = readEffectiveAap(effective(updated));
      return {
        mode: 'automatic-restart',
        requiresSignIn:
          current.baseUrl !== candidate.baseUrl ||
          current.clientId !== candidate.clientId ||
          current.clientSecret !== candidate.clientSecret ||
          current.checkSSL !== candidate.checkSSL ||
          current.oauthCheckSSL !== candidate.oauthCheckSSL,
      };
    },
  };
}
