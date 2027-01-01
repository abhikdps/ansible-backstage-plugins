import {
  liveOciManualRefreshPath,
  ociManualRefreshDefault,
  ociManualRefreshPath,
  ociManualRefreshSettings,
} from '@ansible/automation-content-common/adminSettings';
import {
  bindLiveSettings,
  booleanStartupSetting,
  type SettingsOwnerFactory,
} from '@ansible/portal-plugin-node';

export const automationContentSettingsOwner: SettingsOwnerFactory = ({
  config,
}) => {
  const manualRefresh = booleanStartupSetting({
    settings: ociManualRefreshSettings,
    name: 'enabled',
    path: ociManualRefreshPath,
    defaultValue: ociManualRefreshDefault,
  });
  return {
    id: 'automation-content',
    sections: [manualRefresh.setup],
    admin: [
      bindLiveSettings(config, manualRefresh.admin, {
        pluginId: 'automation-content',
        path: liveOciManualRefreshPath,
      }),
    ],
  };
};
