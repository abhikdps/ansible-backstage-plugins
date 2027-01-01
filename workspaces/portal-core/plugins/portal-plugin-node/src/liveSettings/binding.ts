import type { Config } from '@backstage/config';
import { supportsPersistentLiveSettings } from './config';
import type { SettingsAdminBinding } from '../setupSettings';

export function bindLiveSettings(
  config: Config,
  admin: SettingsAdminBinding,
  target: { pluginId: string; path: string },
) {
  if (supportsPersistentLiveSettings(config, target.pluginId)) {
    const id = admin.settings.id;
    admin.live = {
      ...target,
      readDocument: values => ({
        version: 2,
        ...(Object.keys(values).length && {
          setupContributions: { [id]: { version: 1, values } },
        }),
      }),
      writeDocument: document =>
        document.setupContributions?.[id]?.values ?? {},
    };
  }
  return admin;
}
