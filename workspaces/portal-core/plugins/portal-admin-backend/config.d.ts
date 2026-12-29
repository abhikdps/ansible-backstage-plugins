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
        pah?: {
          /** Enable the local PAH settings contributor and its saved values.
           * @visibility frontend
           */
          enabled?: boolean;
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
        /** Deployment-owned exact AAP base URLs allowed for live setup validation. */
        allowedAapUrls?: string[];
        /** Let a claimed session select the AAP gateway in supervised loopback development. */
        localDev?: boolean;
        /** Allow a local setup operator to select unverified AAP TLS if the connection settings are unlocked. */
        allowUnverifiedAapTls?: boolean;
        /** Bootstrap-safe sections supplied by installed plugins through trusted deployment config. */
        contributions?: SetupSettingsManifest[];
      };
    };
  };
}
