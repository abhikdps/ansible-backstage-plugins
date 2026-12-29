export interface Config {
  ansible?: {
    portal?: {
      authLifecycle?: {
        /** @visibility frontend */
        enabled?: boolean;
        /** Use a same-tab sign-in redirect for the local Portal lifecycle.
         * @visibility frontend
         */
        sameTab?: boolean;
        /** Absolute path to the operator-owned, expiring recovery credential file. */
        recoveryCredentialFile?: string;
      };
    };
  };
  auth?: {
    providers?: {
      /** @visibility frontend */
      rhaap?: {
        [authEnv: string]: {
          clientId: string;
          /**
           * @visibility secret
           */
          clientSecret: string;
          host: string;
          /** Backend-reachable OAuth token host; defaults to the browser-facing host. */
          tokenHost?: string;
          callbackUrl?: string;
          checkSSL?: boolean;
        };
      };
    };
  };
}
