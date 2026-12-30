import type { Config } from '@backstage/config';
import {
  aapConnectionPaths,
  aapConnectionSettings,
  validAapConnection,
  type AapConnectionValues,
  type AapSetupConnection,
} from '@ansible/aap-common';
import type { AdminSettingsState } from '@ansible/portal-extension-common';
import {
  InvalidSetupSettings,
  type SettingsAdminBinding,
} from '@ansible/portal-plugin-node';
import {
  canonicalBase,
  discoverOrganizations,
  organizationPolicy,
} from './discovery';

const secretFields = new Set(['token', 'clientSecret']);

function readEffectiveAap(
  config: Config,
  paths: ReturnType<typeof aapConnectionPaths>,
): AapSetupConnection {
  return {
    baseUrl: config.getString(paths.baseUrl[0]),
    token: config.getString(paths.token[0]),
    clientId: config.getString(paths.clientId[0]),
    clientSecret: config.getString(paths.clientSecret[0]),
    checkSSL: config.getOptionalBoolean('ansible.rhaap.checkSSL') ?? true,
  };
}

export function aapAdminSettings(environment: string): SettingsAdminBinding {
  const paths = aapConnectionPaths(environment);
  return {
    settings: aapConnectionSettings,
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
      return { values, fields };
    },
    update({ document, field }, patch) {
      const aap = { ...(document.aap as AapSetupConnection) };
      for (const [name, value] of Object.entries(patch)) {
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
      if (!validAapConnection(aap)) {
        throw new InvalidSetupSettings(
          'Enter a valid AAP URL and complete connection credentials.',
        );
      }
      return { ...document, aap };
    },
    async automaticRestart({ document, effective }, updated, patch) {
      const current = readEffectiveAap(effective(document), paths);
      const candidate = readEffectiveAap(effective(updated), paths);
      const gatewayChanged =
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

      if (gatewayChanged || current.token !== candidate.token) {
        const config = effective(updated);
        const allowedUrls = config.getOptionalStringArray(
          'ansible.portal.onboarding.allowedAapUrls',
        );
        const policy = organizationPolicy(config, environment);
        let available;
        try {
          available = await discoverOrganizations(
            candidate,
            allowedUrls?.length ? allowedUrls : [candidate.baseUrl],
          );
        } catch {
          throw new InvalidSetupSettings(
            'Could not list AAP organizations. Check the AAP URL, TLS certificate, and service token.',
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
      }

      return {
        mode: 'automatic-restart',
        requiresSignIn:
          current.baseUrl !== candidate.baseUrl ||
          current.clientId !== candidate.clientId ||
          current.clientSecret !== candidate.clientSecret,
      };
    },
  };
}
