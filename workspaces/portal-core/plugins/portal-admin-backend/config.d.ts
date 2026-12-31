import type { SetupSettingsManifest } from '@ansible/portal-extension-common';

export interface Config {
  ansible?: {
    portal?: {
      settings?: {
        /** Revision identity written by the offline projection command. */
        projectedRevision?: string;
        /** Load locally saved settings from the portal-admin database.
         * @visibility frontend
         */
        enabled?: boolean;
        rollout?: {
          /** Allow the deployment worker to activate saved startup revisions. */
          enabled?: boolean;
        };
        cli?: {
          /** Explicit section grants for restricted Backstage external credentials. */
          serviceAccounts?: Array<{
            /** Exact external Backstage subject including its external: prefix. */
            subject: string;
            sections: string[];
            /** Permit plan, apply, and clear in addition to reads. Defaults to false. */
            edit?: boolean;
          }>;
        };
      };
      onboarding?: {
        /** Enable the local portal setup flow.
         * @visibility frontend
         */
        enabled?: boolean;
        /** Operator confirmation that this is a fresh local installation. */
        freshInstall?: boolean;
        /** Absolute path to the private enrollment credential file. */
        credentialFile?: string;
        /** Enable supervised onboarding in a loopback deployment. */
        localDev?: boolean;
        /** Bootstrap-safe sections supplied by installed plugins through trusted deployment config. */
        contributions?: SetupSettingsManifest[];
      };
    };
  };
}
