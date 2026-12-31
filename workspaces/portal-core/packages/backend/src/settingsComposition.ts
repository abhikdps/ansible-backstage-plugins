// Bundled product composition. These exports are loaded before root config.
import {
  aapSettingsOwner,
  aapSetupProfile,
} from '@ansible/aap-node/setupSettings';
import { contentManagementSettingsOwner } from '@ansible/backstage-plugin-catalog-backend-module-content/setupSettings';
import { automationContentSettingsOwner } from '@ansible/plugin-automation-content-backend/setupSettings';
import { contentDevelopmentSettingsOwner } from '@ansible/plugin-scaffolder-backend-module-content-development/setupSettings';
import type { PortalSettingsRegistration } from '@ansible/portal-plugin-node';

export const settingsOwnerCatalog = {
  aap: aapSettingsOwner,
  'content-management': contentManagementSettingsOwner,
  'automation-content': automationContentSettingsOwner,
  'content-development': contentDevelopmentSettingsOwner,
};

export const portalSettingsRegistration: PortalSettingsRegistration = {
  profile: aapSetupProfile,
  owners: Object.values(settingsOwnerCatalog),
};
