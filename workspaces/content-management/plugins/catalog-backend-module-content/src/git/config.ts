import type { Config } from '@backstage/config';
import { supportsLiveSync } from '../liveSync/capability';

export const liveGitPath = '/internal/portal-settings/git';

export const liveGitEnabled = (config: Config) =>
  supportsLiveSync(config, 'ansibleGitContents');
