import type { SchedulerServiceTaskScheduleDefinitionConfig } from '@backstage/backend-plugin-api';

interface RegistryConnectionConfig {
  /** Stable identifier, used in entity annotations. */
  name: string;
  /**
   * Base endpoint URL. Must be an absolute http(s) URL with no embedded
   * credentials, query, or fragment — anything else fails backend
   * startup with an error naming this registry. Surrounding whitespace
   * and scheme case are normalized to canonical form. Credentials go in
   * the `auth` fields, never the URL.
   */
  url: string;
  auth?: {
    type?: 'anonymous' | 'basic' | 'bearer';
    username?: string;
    /** @visibility secret */
    password?: string;
    /** @visibility secret */
    token?: string;
  };
  /**
   * Opt out of transport trust for this registry: admits plain HTTP and
   * skips TLS certificate verification. Off by default — verified HTTPS is
   * the default — and warned about at startup. Local development only.
   */
  insecure?: boolean;
  /**
   * PEM bundle this registry's certificate is verified against, in
   * addition to the process's default root store. Verification stays
   * on — this is how a registry behind a private CA is trusted
   * without `insecure: true`. Trust is additive, so redirects and
   * auth realms on hosts the process already trusts still verify.
   */
  caFile?: string;
  /**
   * Rewrite the bearer-auth realm host to match `url`. Needed when a registry
   * advertises a token endpoint on a hostname the portal cannot reach, such as
   * a registry configured as localhost but accessed from a container.
   */
  rewriteAuthRealmHost?: boolean;
}

interface RegistryConfig extends RegistryConnectionConfig {
  /** Namespaces to enumerate. Requires registry catalog-listing support. */
  namespaces?: string[];
  /**
   * Explicit repositories. Required when the registry does not support
   * catalog enumeration.
   */
  repositories?: string[];
  /** Descriptive tags for exact repository names in this registry. */
  repositoryTags?: Array<{ repository: string; tags: string[] }>;
  owner?: string;
  system?: string;
  /** Schedule for this registry. Omit to use provider defaults. */
  schedule?: SchedulerServiceTaskScheduleDefinitionConfig;
}

export interface Config {
  catalog?: {
    providers?: {
      /** Discovers Ansible automation content from OCI-compliant registries. */
      automationContent?: {
        /** Default owner for emitted entities. */
        owner?: string;
        /** Registry connections approved for first-boot setup. The approval list alone schedules no discovery. */
        approvedRegistries?: RegistryConnectionConfig[];
        /** Active registries. An operator-provided list takes precedence over saved first-boot settings. */
        registries?: RegistryConfig[];
      };
    };
  };
}
