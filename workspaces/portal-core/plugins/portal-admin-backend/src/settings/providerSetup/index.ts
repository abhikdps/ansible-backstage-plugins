import type { Config } from '@backstage/config';
import { aapSyncBinding } from './aap';
import { gitBinding } from './git';
import { ociBinding } from './oci';
import type { IsLocked, SetupProviderBinding } from './forms';

export {
  defaultSchedule,
  getScheduleMinutes,
  hasScheduleEdit,
  InvalidSetupSettings,
  operatorLock,
  projectSchedule,
  resolveSetupSchedule,
  scheduleValues,
} from './forms';
export type { SetupProviderBinding } from './forms';

export function providerSetupBindings(
  config: Config,
  aapRoot: string,
  contentRoot: string,
  isLocked: IsLocked,
): SetupProviderBinding[] {
  return [
    aapSyncBinding(config, aapRoot, isLocked, 'orgsUsersTeams'),
    aapSyncBinding(config, aapRoot, isLocked, 'jobTemplates'),
    gitBinding(config, contentRoot, isLocked),
    ociBinding(config, isLocked),
  ];
}
