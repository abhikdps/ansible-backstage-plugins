const http = require('node:http');
const { createHash, randomBytes } = require('node:crypto');

// This fixture serves synthetic data and accepts connections only on loopback.
const appPort = Number(process.env.PORTAL_TEST_APP_PORT || 3000);
const backendPort = Number(process.env.PORTAL_TEST_BACKEND_PORT || 7007);
const aapPort = Number(process.env.PORTAL_TEST_AAP_PORT || 17077);
const callback = `http://127.0.0.1:${backendPort}/api/auth/rhaap/handler/frame`;
const app = `http://127.0.0.1:${appPort}/`;
const credentials = {
  clientId: 'wizard-client',
  clientSecret: 'wizard-secret',
  serviceToken: 'wizard-token',
};
const person = {
  id: 1,
  username: 'wizard-admin',
  first_name: 'Wizard',
  last_name: 'Admin',
  email: 'wizard-admin@example.test',
  is_superuser: true,
  is_active: true,
};
const organizations = [
  { id: 12, name: 'Engineering' },
  { id: 24, name: 'Platform' },
].map(org => ({
  ...org,
  description: 'Local demo organization',
  related: { users: '/api/gateway/v1/users/', teams: '/api/gateway/v1/teams/' },
}));
const codes = new Map();
const refreshTokens = new Map();
const accessTokens = new Set();
const randomToken = () => randomBytes(24).toString('base64url');
const listing = results => ({
  count: results.length,
  next: null,
  previous: null,
  results,
});

function reply(res, status, value) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(value));
}
function issue(res, refresh = randomToken()) {
  const access = randomToken();
  const precedingAccess = refreshTokens.get(refresh);
  if (precedingAccess) accessTokens.delete(precedingAccess);
  refreshTokens.set(refresh, access);
  accessTokens.add(access);
  reply(res, 200, {
    access_token: access,
    refresh_token: refresh,
    expires_in: 3600,
    token_type: 'Bearer',
    scope: 'read write',
  });
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${aapPort}`);
    const q = url.searchParams;
    const bearer = req.headers.authorization?.replace(/^Bearer /, '');
    if (url.pathname === '/health') return reply(res, 200, { fixture: true });
    if (req.method === 'GET' && url.pathname === '/o/authorize/') {
      if (
        q.get('redirect_uri') !== callback ||
        q.get('client_id') !== credentials.clientId ||
        q.get('code_challenge_method') !== 'S256' ||
        !q.get('code_challenge') ||
        !q.get('state')
      ) {
        return reply(res, 400, { error: 'invalid_fixture_oauth_request' });
      }
      for (const [code, value] of codes)
        if (value.expiresAt < Date.now()) codes.delete(code);
      const code = randomToken();
      codes.set(code, {
        challenge: q.get('code_challenge'),
        expiresAt: Date.now() + 60_000,
      });
      const destination = new URL(callback);
      destination.searchParams.set('state', q.get('state'));
      destination.searchParams.set('code', code);
      res.writeHead(302, {
        Location: destination.href,
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
    if (
      req.method === 'POST' &&
      ['/o/token/', '/o/revoke_token/'].includes(url.pathname)
    ) {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 16_384)
          return reply(res, 413, { error: 'request_too_large' });
      }
      const form = new URLSearchParams(body);
      if (
        form.get('client_id') !== credentials.clientId ||
        form.get('client_secret') !== credentials.clientSecret
      ) {
        return reply(res, 401, { error: 'invalid_client' });
      }
      if (url.pathname === '/o/revoke_token/') {
        const refresh = form.get('token');
        const access = refreshTokens.get(refresh);
        if (access) accessTokens.delete(access);
        refreshTokens.delete(refresh);
        return reply(res, 200, {});
      }
      if (form.get('grant_type') === 'refresh_token') {
        const refresh = form.get('refresh_token');
        return refreshTokens.has(refresh)
          ? issue(res, refresh)
          : reply(res, 400, { error: 'invalid_grant' });
      }
      const code = form.get('code');
      const grant = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256')
        .update(form.get('code_verifier') ?? '')
        .digest('base64url');
      if (
        form.get('redirect_uri') !== callback ||
        !grant ||
        grant.expiresAt < Date.now() ||
        grant.challenge !== challenge
      ) {
        return reply(res, 400, { error: 'invalid_grant' });
      }
      return issue(res);
    }
    if (
      url.pathname === '/o/logout/' &&
      q.get('post_logout_redirect_uri') === app
    ) {
      res.writeHead(302, { Location: app });
      return res.end();
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/')) {
      if (bearer !== credentials.serviceToken && !accessTokens.has(bearer))
        return reply(res, 403, {});
      if (url.pathname === '/api/gateway/v1/me/')
        return reply(res, 200, listing([person]));
      if (url.pathname === '/api/gateway/v1/users/1/')
        return reply(res, 200, person);
      if (url.pathname === '/api/gateway/v1/users/')
        return reply(res, 200, listing([person]));
      if (url.pathname === '/api/gateway/v1/organizations/')
        return reply(res, 200, listing(organizations));
      return reply(res, 200, listing([]));
    }
    return reply(res, 404, {});
  })
  .listen(aapPort, '127.0.0.1', () => {
    console.log(`AAP fixture listening on http://127.0.0.1:${aapPort}`);
  });
