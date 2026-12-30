import {
  setupScheduleFields,
  type SettingsContribution,
  type SetupSettingsSection,
} from '@ansible/portal-extension-common';

export const gitDiscoverySetupSettings: SetupSettingsSection = {
  id: 'automation-content.git-discovery',
  title: 'Git discovery',
  category: 'Content Management',
  schema: {
    type: 'object',
    properties: {
      enabled: { type: 'boolean', title: 'Enable Git discovery' },
      ...setupScheduleFields('Default discovery'),
      sources: {
        type: 'array',
        title: 'Git sources',
        addLabel: 'Add source',
        itemLabel: 'Source',
        description:
          'Select a deployment-approved SCM connection for each organization or group.',
        maxItems: 30,
        items: {
          type: 'object',
          required: ['connection', 'name'],
          properties: {
            connection: { type: 'string', title: 'Approved SCM connection' },
            name: {
              type: 'string',
              title: 'Organization or group',
              minLength: 1,
              maxLength: 255,
            },
            branches: {
              type: 'string',
              title: 'Branches',
              description:
                'Comma-separated. Leave empty to use the default branch.',
            },
            tags: {
              type: 'string',
              title: 'Tag patterns',
              description: 'Comma-separated. Glob patterns are supported.',
            },
            galaxyFilePaths: {
              type: 'string',
              title: 'Galaxy file paths',
              description:
                'Comma-separated directories to crawl for Galaxy files. Leave empty to start at the repository root.',
            },
            crawlDepth: {
              type: 'integer',
              title: 'Crawl depth',
              minimum: 0,
              maximum: 20,
            },
            ...setupScheduleFields('Source override'),
          },
        },
      },
    },
  },
};

export const ociDiscoverySetupSettings: SetupSettingsSection = {
  id: 'automation-content.oci-discovery',
  title: 'OCI registries',
  category: 'Content Management',
  schema: {
    type: 'object',
    properties: {
      owner: { type: 'string', title: 'Default catalog owner' },
      registries: {
        type: 'array',
        title: 'Registries',
        addLabel: 'Add registry',
        itemLabel: 'Registry',
        description:
          'Each schedule applies to the whole registry. Endpoints, credentials, and TLS trust come from deployment configuration.',
        maxItems: 30,
        items: {
          type: 'object',
          required: ['registry'],
          properties: {
            registry: { type: 'string', title: 'Deployment-approved registry' },
            namespaces: {
              type: 'string',
              title: 'Namespaces',
              description: 'Separate namespaces with commas.',
            },
            repositories: {
              type: 'string',
              title: 'Explicit repositories',
              description: 'Separate full repository names with commas.',
            },
            owner: { type: 'string', title: 'Registry catalog owner' },
            system: { type: 'string', title: 'Catalog system' },
            ...setupScheduleFields('Registry sync'),
            repositoryTags: {
              type: 'array',
              title: 'Repository tags',
              itemLabel: 'Repository',
              addLabel: 'Add repository tags',
              maxItems: 30,
              items: {
                type: 'object',
                required: ['repository', 'tags'],
                properties: {
                  repository: {
                    type: 'string',
                    title: 'Repository',
                    minLength: 1,
                  },
                  tags: {
                    type: 'string',
                    title: 'Catalog tags',
                    minLength: 1,
                    description: 'Separate catalog tags with commas.',
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

function discoverySettings(
  section: SetupSettingsSection,
): SettingsContribution {
  const { id, title, category, schema } = section;
  return {
    id,
    title,
    category,
    schema: { ...schema },
    getOperationId: `${id}.read`,
    saveOperationId: `${id}.save`,
  };
}

export const gitDiscoverySettings = discoverySettings(
  gitDiscoverySetupSettings,
);
export const ociDiscoverySettings = discoverySettings(
  ociDiscoverySetupSettings,
);
