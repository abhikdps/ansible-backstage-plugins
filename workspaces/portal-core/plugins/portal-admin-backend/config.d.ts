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
