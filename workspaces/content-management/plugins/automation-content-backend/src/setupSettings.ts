import {
  ociManualRefreshDefault,
  ociManualRefreshPath,
  ociManualRefreshSettings,
} from '@ansible/automation-content-common/adminSettings';
import {
  booleanStartupSetting,
  type SettingsOwnerFactory,
} from '@ansible/portal-plugin-node';

export const automationContentSettingsOwner: SettingsOwnerFactory = () => {
  const manualRefresh = booleanStartupSetting({
    settings: ociManualRefreshSettings,
    name: 'enabled',
    path: ociManualRefreshPath,
    defaultValue: ociManualRefreshDefault,
  });
  return {
    id: 'automation-content',
    sections: [manualRefresh.setup],
    admin: [manualRefresh.admin],
  };
};
