import type { Config } from '@backstage/config';
import {
  contentAuthoringSettings,
  contentDevelopmentSettingsEnabled,
  eePublishingSettings,
} from '@ansible/content-development-common/adminSettings';
import {
  formFor,
  InvalidSetupSettings,
  operatorLock,
  parsePublicHttpsUrl,
  type SettingsAdminContext,
  type SettingsOwnerFactory,
  type Values,
} from '@ansible/portal-plugin-node';
import { validateAnsibleConfig } from './actions/utils/config';

const popupPath = 'ansible.ee.usePopupOAuth';
const devSpacesPath = 'ansible.devSpaces.baseUrl';
const creatorHostPath = 'ansible.creatorService.baseUrl';
const creatorPortPath = 'ansible.creatorService.port';
const statusOnly = 'Managed by deployment configuration';

function approvedEndpoints(config: Config) {
  const endpoints = new Map<string, { label: string; url: string }>();
  const urls = new Set<string>();
  for (const entry of config.getOptionalConfigArray(
    'ansible.content-development.approvedDevSpacesEndpoints',
  ) ?? []) {
    const id = entry.getString('id');
    const label = entry.getString('label').trim();
    const url = parsePublicHttpsUrl(entry.getString('url'))?.href;
    if (
      !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id) ||
      !label ||
      !url ||
      endpoints.has(id) ||
      urls.has(url)
    ) {
      throw new Error(
        'Dev Spaces approvals require unique IDs and HTTPS URLs, and a display label for each endpoint.',
      );
    }
    endpoints.set(id, { label, url });
    urls.add(url);
  }
  return endpoints;
}

function creatorServiceStatus(config: Config) {
  if (!config.has(creatorHostPath) && !config.has(creatorPortPath))
    return 'Not configured';
  try {
    validateAnsibleConfig(config);
    if (config.getString(creatorHostPath).trim()) return 'Configured';
  } catch {
    // The status is public to setup operators. Validation details stay private.
  }
  return 'Incomplete configuration';
}

function saveField(
  { document }: SettingsAdminContext,
  section: string,
  values: Values,
) {
  const previous = document.setupContributions?.[section];
  return {
    ...document,
    setupContributions: {
      ...document.setupContributions,
      [section]: {
        version: 1,
        values: {
          ...(previous?.version === 1 ? previous.values : {}),
          ...values,
        },
      },
    },
  };
}

export const contentDevelopmentSettingsOwner: SettingsOwnerFactory = ({
  config,
  field,
}) => {
  if (config.getOptionalBoolean(contentDevelopmentSettingsEnabled) === false)
    return undefined;

  const endpoints = approvedEndpoints(config);
  const options = Array.from(endpoints, ([value, endpoint]) => ({
    value,
    label: endpoint.label,
  }));
  const devSpacesField = field([devSpacesPath]);
  const missingApprovals =
    options.length === 0
      ? 'No approved Dev Spaces endpoints are configured'
      : undefined;
  const endpointLock = devSpacesField.locked ? operatorLock : missingApprovals;

  function endpointUrl(value: unknown) {
    const endpoint =
      typeof value === 'string' ? endpoints.get(value) : undefined;
    if (!endpoint)
      throw new InvalidSetupSettings('Select an approved Dev Spaces endpoint.');
    return endpoint.url;
  }

  function authoringValues(effective: Config) {
    const url = parsePublicHttpsUrl(effective.getOptional(devSpacesPath))?.href;
    const selected = options.find(
      option => endpoints.get(option.value)?.url === url,
    );
    return {
      devSpacesEndpoint: endpointLock
        ? (selected?.label ??
          (effective.has(devSpacesPath)
            ? 'Configured by deployment'
            : undefined))
        : selected?.value,
      creatorServiceStatus: creatorServiceStatus(effective),
    };
  }

  const popupValues = (effective: Config) => ({
    usePopupOAuth: effective.getOptionalBoolean(popupPath) ?? false,
  });

  return {
    id: 'content-development',
    sections: [
      {
        form: formFor(
          eePublishingSettings,
          { usePopupOAuth: popupPath },
          popupValues(config),
          key => field([key]).locked,
        ),
        paths: [popupPath],
        frontendPaths: [popupPath],
        project: values => [[popupPath, values.usePopupOAuth]],
      },
      {
        form: {
          ...contentAuthoringSettings,
          schema: {
            ...contentAuthoringSettings.schema,
            properties: {
              ...contentAuthoringSettings.schema.properties,
              devSpacesEndpoint: {
                ...contentAuthoringSettings.schema.properties.devSpacesEndpoint,
                type: 'string',
                options,
              },
            },
          },
          values: authoringValues(config),
          locked: {
            ...(endpointLock && { devSpacesEndpoint: endpointLock }),
            creatorServiceStatus: statusOnly,
          },
        },
        paths: [devSpacesPath],
        frontendPaths: [{ path: devSpacesPath, type: 'https-url' }],
        project: ({ devSpacesEndpoint }) =>
          devSpacesEndpoint === undefined
            ? []
            : [[devSpacesPath, endpointUrl(devSpacesEndpoint)]],
      },
    ],
    admin: [
      {
        settings: eePublishingSettings,
        headless: { fields: ['usePopupOAuth'], clearFields: ['usePopupOAuth'] },
        read: ({ document, effective }) => ({
          values: popupValues(effective(document)),
          fields: { usePopupOAuth: field([popupPath]) },
        }),
        update(context, patch) {
          const { usePopupOAuth } = patch;
          if (
            field([popupPath]).locked ||
            Object.keys(patch).length !== 1 ||
            typeof usePopupOAuth !== 'boolean'
          )
            throw new InvalidSetupSettings(
              'The publishing preference must be editable and boolean.',
            );
          return saveField(context, eePublishingSettings.id, { usePopupOAuth });
        },
      },
      {
        settings: contentAuthoringSettings,
        headless: {
          fields: ['devSpacesEndpoint'],
          clearFields: ['devSpacesEndpoint'],
        },
        read: ({ document, effective }) => {
          const creator = field([creatorHostPath, creatorPortPath]);
          return {
            values: authoringValues(effective(document)),
            fields: {
              devSpacesEndpoint: endpointLock
                ? { ...devSpacesField, locked: true, reason: endpointLock }
                : { ...devSpacesField, options },
              creatorServiceStatus: {
                source: creator.locked ? creator.source : 'default',
                locked: true,
                reason: statusOnly,
              },
            },
          };
        },
        update(context, patch) {
          const { devSpacesEndpoint } = patch;
          if (
            endpointLock ||
            Object.keys(patch).some(key => key !== 'devSpacesEndpoint')
          )
            throw new InvalidSetupSettings(
              'Only the Dev Spaces selection can be edited.',
            );
          endpointUrl(devSpacesEndpoint);
          return saveField(context, contentAuthoringSettings.id, {
            devSpacesEndpoint,
          });
        },
      },
    ],
  };
};
