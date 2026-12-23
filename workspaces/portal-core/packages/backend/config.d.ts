export interface Config {
  ansible?: {
    portal?: {
      settings?: {
        /** Load locally saved AAP settings from the portal-admin database. */
        enabled?: boolean;
      };
      onboarding?: {
        /** Enable the local portal setup flow. */
        enabled?: boolean;
        /** Operator confirmation that this is a fresh local installation. */
        freshInstall?: boolean;
        /** Absolute path to the private enrollment credential file. */
        credentialFile?: string;
      };
    };
  };
}
