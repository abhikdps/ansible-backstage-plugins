import type { SettingsContribution } from '@ansible/portal-extension-common';

export const aapConnectionSettings: SettingsContribution = {
  id: 'ansible.aap-connection',
  title: 'AAP connection',
  category: 'Connections',
  getOperationId: 'ansible.aap-connection.read',
  saveOperationId: 'ansible.aap-connection.save',
  schema: {
    type: 'object',
    properties: {
      baseUrl: { type: 'string', title: 'AAP URL' },
      clientId: { type: 'string', title: 'OAuth client ID' },
      token: { type: 'string', title: 'Service token' },
      clientSecret: { type: 'string', title: 'OAuth client secret' },
    },
  },
  uiSchema: {
    token: { 'ui:widget': 'password' },
    clientSecret: { 'ui:widget': 'password' },
  },
};

export interface AapConnectionValues {
  baseUrl: string;
  token: string;
  clientId: string;
  clientSecret: string;
}

export function aapConnectionPaths(environment: string) {
  const auth = `auth.providers.rhaap.${environment}`;
  return {
    baseUrl: ['ansible.rhaap.baseUrl', `${auth}.host`],
    token: ['ansible.rhaap.token'],
    clientId: [`${auth}.clientId`],
    clientSecret: [`${auth}.clientSecret`],
  };
}

export function validAapConnection(values: Partial<AapConnectionValues>) {
  if (
    ![values.baseUrl, values.token, values.clientId, values.clientSecret].every(
      value =>
        typeof value === 'string' && value.trim() && value.length <= 2048,
    )
  ) {
    return false;
  }
  try {
    const url = new URL(values.baseUrl!);
    const localHttp =
      url.protocol === 'http:' &&
      ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    return (
      (url.protocol === 'https:' || localHttp) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}
