# auth-backend-module-rhaap-provider

The auth-backend-module-rhaap-provider is an authentication plugin for Red Hat Ansible Automation Platform (AAP) that enables OAuth2-based single sign-on (SSO) integration with Backstage.

## Overview

This plugin provides external authentication capabilities using AAP's OAuth2 implementation, allowing users to authenticate with Backstage using their existing AAP credentials.

**Note**: This plugin handles authentication only. For complete AAP integration, you also need:

- [Split catalog modules](../../../../docs/plugins/catalog.md) for user/team synchronization and JIT provisioning, with explicit [AAP backend services](../aap-backend/README.md)
- Proper RBAC configuration for access control

For comprehensive setup and configuration instructions, see the [External Authentication Documentation](../../docs/features/external-authentication.md).

## Installation

Build plugin as a dynamic plugin. Then configure your RHDH to load tar.gz with the plugin.

## Configuration

### AAP, Create OAuth2 application

OAuth2 application needs to be created in the AAP.
Required properties:

- Organization: Default
- Authorization grant type: Authorization code
- Client type: confidential
- Redirect URIs: "https://RHDH_IP_OR_DNS_NAME/api/auth/rhaap/handler/frame"

### RHDH,

Fragment for `app-config.local.yaml`:

```yaml
enableExperimentalRedirectFlow: true
signInPage: rhaap
auth:
  environment: development
  providers:
    rhaap:
      development:
        host: ${AAP_HOST}
        # tokenHost: https://aap.internal.example.com/api
        checkSSL: true
        clientId: ${AAP_AUTH_CLIENT_ID}
        clientSecret: ${AAP_AUTH_CLIENT_SECRET}
        signIn:
          resolvers:
            - resolver: usernameMatchingUser
```

The browser uses `host` for authorization. If the backend reaches AAP through a different URL, set `tokenHost` to that base URL, including any path prefix. The backend appends `/o/token/` for code exchange and refresh. When `tokenHost` is omitted, the backend uses `host`.

The provider's `checkSSL` setting defaults to `true` and controls certificate verification for token requests. Review any existing `false` override before upgrading. Other AAP API requests continue to use `ansible.rhaap.baseUrl` and `ansible.rhaap.checkSSL`.

## Deployment Notes

The PKCE code verifier used during OAuth login is stored in a browser cookie (`rhaap-pkce`, HttpOnly, SameSite=Lax, 10-minute expiry; Secure flag is set automatically when using HTTPS). This ensures login works correctly across multiple backend replicas without requiring session affinity or sticky sessions.

## Detailed Documentation

For comprehensive configuration, troubleshooting, and advanced usage, see:

- [External Authentication Documentation](../../docs/features/external-authentication.md) - Complete setup and configuration guide
- [Users, Teams, and Organizations Sync](../../docs/features/users-teams-organizations.md) - User catalog synchronization
- [Job Template Execution](../../docs/features/job-templates.md) - Executing AAP job templates with authenticated users

## Portal authentication handoff

Enable `ansible.portal.authLifecycle.enabled` with the native AAP sign-in
extension and Portal Settings permissions. Complete handoff after signing in
through AAP as a superuser who has Portal Settings read and update permissions.

Set `ansible.portal.authLifecycle.recoveryCredentialFile` to an absolute path
to offer temporary local recovery. The backend operator owns the file and
limits its permissions to the owner. The JSON fields are `token` (32 random
bytes encoded as unpadded base64url), `issuedAt`, and `expiresAt` (UTC ISO 8601
timestamps at most one hour apart). Supply a new credential for each recovery
session. Removing the file ends access immediately. A recovery session exposes
redacted authentication status and instructions for offline settings recovery.
The session never grants access to Backstage APIs. Run configuration rollback
through the deployment's existing offline recovery tooling.
