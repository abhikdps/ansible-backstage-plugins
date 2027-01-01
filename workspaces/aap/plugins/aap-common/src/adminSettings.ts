import type {
  SettingsContribution,
  SetupSettingsSection,
} from '@ansible/portal-extension-common';
import { setupScheduleFields } from '@ansible/portal-extension-common';

const connectionFields = {
  baseUrl: { type: 'string', title: 'AAP URL', format: 'uri' },
  clientId: { type: 'string', title: 'OAuth client ID' },
  token: { type: 'string', title: 'Service token' },
  clientSecret: { type: 'string', title: 'OAuth client secret' },
} as const;
const tlsFields = {
  checkSSL: { type: 'boolean', title: 'Verify AAP API certificates' },
  oauthCheckSSL: {
    type: 'boolean',
    title: 'Verify AAP OAuth token endpoint certificates',
  },
} as const;
const connectionSection = {
  id: 'ansible.aap-connection',
  title: 'AAP connection',
  category: 'Connections',
};

export const aapConnectionSettings: SettingsContribution = {
  ...connectionSection,
  getOperationId: 'ansible.aap-connection.read',
  saveOperationId: 'ansible.aap-connection.save',
  schema: {
    type: 'object',
    properties: { ...connectionFields, ...tlsFields },
  },
  uiSchema: {
    token: { 'ui:widget': 'password' },
    clientSecret: { 'ui:widget': 'password' },
    checkSSL: { 'ui:widget': 'BooleanSwitch' },
    oauthCheckSSL: { 'ui:widget': 'BooleanSwitch' },
  },
};

export const automationHubShortcutPath = 'ansible.automationHub.baseUrl';
export const aapPresentationSettingsPath = '/presentation-settings';
export const aapLiveFeedbackPath = '/internal/live-settings/feedback';
export const aapLiveAutomationHubPath =
  '/internal/live-settings/automation-hub';

export type AapPresentationSettings = {
  feedbackEnabled: boolean;
  automationHubUrl: string | null;
};

export const aapFeedbackPath = 'ansible.feedback.enabled';

export const aapAutomationHubSettings = {
  id: 'ansible.automation-hub-shortcut',
  title: 'Automation Hub shortcut',
  category: 'Ansible',
  getOperationId: 'ansible.automation-hub-shortcut.read',
  saveOperationId: 'ansible.automation-hub-shortcut.save',
  schema: {
    type: 'object',
    properties: {
      endpoint: {
        type: 'string',
        title: 'Automation Hub destination',
        description:
          'Used by the Automation Hub shortcut on the Ansible overview.',
      },
    },
  },
} satisfies SettingsContribution & Pick<SetupSettingsSection, 'schema'>;

export const aapFeedbackSettings = {
  id: 'ansible.feedback',
  title: 'Feedback',
  category: 'Ansible',
  getOperationId: 'ansible.feedback.read',
  saveOperationId: 'ansible.feedback.save',
  schema: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean', title: 'Show feedback button' },
    },
  },
  uiSchema: { enabled: { 'ui:widget': 'BooleanSwitch' } },
} satisfies SettingsContribution & Pick<SetupSettingsSection, 'schema'>;

export const aapSetupSettings: SetupSettingsSection = {
  ...connectionSection,
  secretFields: ['token', 'clientSecret'],
  schema: {
    type: 'object',
    required: Object.keys(connectionFields),
    properties: { ...connectionFields, ...tlsFields },
  },
};

export const aapIdentitySetupSettings: SetupSettingsSection = {
  id: 'ansible.aap-identity-sync',
  title: 'AAP identity synchronization',
  category: 'AAP synchronization',
  schema: {
    type: 'object',
    properties: {
      enabled: {
        type: 'boolean',
        title: 'Sync organizations, users, and teams',
      },
      ...setupScheduleFields('Identity sync'),
    },
  },
};

export const aapTemplatesSetupSettings: SetupSettingsSection = {
  id: 'ansible.aap-template-sync',
  title: 'AAP job-template synchronization',
  category: 'AAP synchronization',
  schema: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean', title: 'Sync job templates' },
      ...setupScheduleFields('Job-template sync'),
      labels: {
        type: 'string',
        title: 'Include labels',
        description:
          'Separate labels with commas. Leave empty to include all labels.',
      },
      excludeLabels: {
        type: 'string',
        title: 'Exclude labels',
        description: 'Separate labels with commas.',
      },
      surveyEnabled: {
        type: 'string',
        title: 'Survey filter',
        options: [
          { value: 'all', label: 'All job templates' },
          { value: 'with', label: 'With a survey' },
          { value: 'without', label: 'Without a survey' },
        ],
      },
    },
  },
};

function syncSettings(section: SetupSettingsSection): SettingsContribution {
  const { id, title, schema } = section;
  const identity = section === aapIdentitySetupSettings;
  return {
    id,
    title,
    category: 'Sync Settings',
    schema: {
      ...schema,
      properties: {
        ...schema.properties,
        ...(identity && {
          organizations: { type: 'string', title: 'AAP organizations' },
          identityMode: { type: 'string', title: 'Identity mode' },
        }),
      },
    },
    getOperationId: `${id}.read`,
    saveOperationId: `${id}.save`,
    uiSchema: {
      enabled: { 'ui:widget': 'BooleanSwitch' },
      frequency: { 'ui:widget': 'NumberInput' },
      timeout: { 'ui:widget': 'NumberInput' },
      ...(!identity && {
        labels: { 'ui:emptyValue': '' },
        excludeLabels: { 'ui:emptyValue': '' },
      }),
    },
  };
}

export const aapIdentitySyncSettings = syncSettings(aapIdentitySetupSettings);
export const aapTemplateSyncSettings = syncSettings(aapTemplatesSetupSettings);

export interface AapConnectionValues {
  baseUrl: string;
  token: string;
  clientId: string;
  clientSecret: string;
}

export type AapSetupConnection = AapConnectionValues & {
  checkSSL?: boolean;
  oauthCheckSSL?: boolean;
};

export function aapTlsPaths(environment: string) {
  return {
    checkSSL: 'ansible.rhaap.checkSSL',
    oauthCheckSSL: `auth.providers.rhaap.${environment}.checkSSL`,
  };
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
