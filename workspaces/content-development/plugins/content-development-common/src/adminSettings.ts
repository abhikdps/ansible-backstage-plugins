import type {
  SettingsContribution,
  SetupSettingsSection,
} from '@ansible/portal-extension-common';

export const contentDevelopmentSettingsEnabled =
  'ansible.content-development.enabled';

function section(
  definition: SetupSettingsSection,
  uiSchema?: SettingsContribution['uiSchema'],
): SetupSettingsSection & SettingsContribution {
  return {
    ...definition,
    schema: { ...definition.schema },
    uiSchema,
    getOperationId: `${definition.id}.read`,
    saveOperationId: `${definition.id}.save`,
  };
}

export const contentAuthoringSettings = section({
  id: 'content-development.authoring',
  title: 'Content authoring',
  category: 'Content Development',
  schema: {
    type: 'object',
    properties: {
      devSpacesEndpoint: {
        type: 'string',
        title: 'Dev Spaces endpoint',
        description:
          'Used by the Portal shortcut and Scaffolder repository links.',
      },
      creatorServiceStatus: {
        type: 'string',
        title: 'Creator Service',
      },
    },
  },
});

export const eePublishingSettings = section(
  {
    id: 'content-development.ee-publishing',
    title: 'Execution Environment publishing',
    category: 'Content Development',
    schema: {
      type: 'object',
      properties: {
        usePopupOAuth: {
          type: 'boolean',
          title: 'Use a pop-up for publishing sign-in',
          description:
            'Use a pop-up for github.com and gitlab.com when the host enables OAuth redirects.',
        },
      },
    },
  },
  { usePopupOAuth: { 'ui:widget': 'BooleanSwitch' } },
);
