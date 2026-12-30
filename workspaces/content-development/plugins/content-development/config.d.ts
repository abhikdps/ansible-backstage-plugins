export interface Config {
  ansible?: {
    'content-development'?: {
      /** Enable Content Development settings when installed. @visibility frontend */
      enabled?: boolean;
    };
    ee?: {
      /** Use the built-in popup OAuth clients for native EE publishing. @visibility frontend */
      usePopupOAuth?: boolean;
    };
    rhaap?: {
      /** Private Automation Hub registry base URL. @visibility frontend */
      baseUrl?: string;
    };
  };
}
