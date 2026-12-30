import {
  formFor,
  type SettingsOwnerFactory,
} from '@ansible/portal-plugin-node';

const path = 'ansible.ee.usePopupOAuth';

export const contentDevelopmentSettingsOwner: SettingsOwnerFactory = ({
  config,
  field,
}) => {
  if (
    config.getOptionalBoolean('ansible.content-development.enabled') === false
  )
    return undefined;
  return {
    id: 'content-development',
    sections: [
      {
        form: formFor(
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
                },
              },
            },
          },
          { usePopupOAuth: path },
          {
            usePopupOAuth: config.getOptionalBoolean(path) ?? false,
          },
          key => field([key]).locked,
        ),
        paths: [path],
        frontendPaths: [path],
        project(values) {
          return [[path, values.usePopupOAuth]];
        },
      },
    ],
  };
};
