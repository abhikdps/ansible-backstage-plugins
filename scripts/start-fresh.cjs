const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { parseArgs } = require('node:util');

const repo = path.resolve(__dirname, '..');
const host = '127.0.0.1';
const setupPath = '/api/portal-admin/setup';
const startupTimeout = 180_000;

function parsePort(value, fallback) {
  const port = Number(value ?? fallback);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Use a port number from 1024 to 65535.');
  }
  return port;
}

async function checkPorts(...ports) {
  if (new Set(ports).size !== ports.length) {
    throw new Error('The app and backend ports must be different.');
  }
  for (const port of ports) {
    await new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once('error', error => {
        reject(new Error(`Cannot bind ${host}:${port} (${error.code}).`));
      });
      probe.listen(port, host, () => probe.close(resolve));
    });
  }
}

const writePrivate = (file, data) =>
  fs.writeFile(file, data, { flag: 'wx', mode: 0o600 });
const writeJson = (file, data) =>
  writePrivate(file, `${JSON.stringify(data, null, 2)}\n`);

async function createProfile(appPort, backendPort) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'portal-fresh-'));
  const appUrl = `http://${host}:${appPort}`;
  const backendUrl = `http://${host}:${backendPort}`;
  const database = path.join(directory, 'portal-admin.sqlite');
  const credentialFile = path.join(directory, 'enrollment.json');
  const profile = {
    appPort,
    backendPort,
    backendSecret: randomBytes(32).toString('base64'),
    signingKey: randomBytes(32).toString('base64'),
  };
  await writePrivate(database, '');
  await writeJson(credentialFile, {
    token: randomBytes(32).toString('base64url'),
    expiresAt: new Date(Date.now() + 55 * 60_000).toISOString(),
  });
  await writeJson(path.join(directory, 'app-config.json'), {
    app: { baseUrl: appUrl },
    backend: {
      baseUrl: backendUrl,
      listen: { host, port: backendPort },
      cors: { origin: appUrl },
      database: {
        plugin: {
          'portal-admin': {
            connection: { directory, filename: 'portal-admin.sqlite' },
          },
        },
      },
    },
    ansible: {
      portal: {
        onboarding: {
          enabled: true,
          freshInstall: true,
          localDev: true,
          credentialFile,
        },
        settings: { enabled: true },
      },
      compliance: { enabled: false },
      rhaap: { checkSSL: true },
    },
    auth: { providers: { rhaap: { development: { checkSSL: true } } } },
    enableExperimentalRedirectFlow: false,
  });
  await writeJson(path.join(directory, 'profile.json'), profile);
  return { ...profile, directory };
}

async function resumeProfile(location) {
  const directory = path.resolve(location);
  const info = await fs.lstat(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid() ||
    info.mode & 0o077
  ) {
    throw new Error(
      'Use a private profile directory owned by the current user.',
    );
  }
  const profile = JSON.parse(
    await fs.readFile(path.join(directory, 'profile.json'), 'utf8'),
  );
  parsePort(profile.appPort);
  parsePort(profile.backendPort);
  if (
    ![profile.signingKey, profile.backendSecret].every(
      value => typeof value === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(value),
    )
  ) {
    throw new Error('The profile is missing its signing or encryption key.');
  }
  const configFile = path.join(directory, 'app-config.json');
  const config = JSON.parse(await fs.readFile(configFile, 'utf8'));
  const packages = config.app?.packages;
  // Remove the exact discovery override written by the original launcher.
  if (
    Array.isArray(packages?.include) &&
    packages.include.length === 0 &&
    Object.keys(packages).length === 1
  ) {
    delete config.app.packages;
    const replacement = `${configFile}.${randomBytes(6).toString('hex')}`;
    try {
      await writeJson(replacement, config);
      await fs.rename(replacement, configFile);
    } finally {
      await fs.rm(replacement, { force: true });
    }
  }
  return { ...profile, directory };
}

function startPortal(profile) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(APP_CONFIG_|AAP_|AUTH_GITHUB_|AUTH_GITLAB_)/.test(key),
    ),
  );
  // Explicit config inputs bypass app-config.local.yaml and the normal dotenv wrapper.
  delete env.GITHUB_INTEGRATION_TOKEN;
  delete env.GITLAB_INTEGRATION_TOKEN;
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  const child = spawn(
    process.execPath,
    [
      path.join(repo, 'node_modules/.bin/backstage-cli'),
      'repo',
      'start',
      '--config',
      path.join(repo, 'app-config.yaml'),
      '--config',
      path.join(profile.directory, 'app-config.json'),
    ],
    {
      cwd: repo,
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        ...env,
        NODE_ENV: 'development',
        NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --no-node-snapshot`,
        BACKEND_SECRET: profile.backendSecret,
        AUTH_SIGNING_KEY: profile.signingKey,
      },
    },
  );
  const portal = { pid: child.pid, exit: undefined };
  portal.done = new Promise(resolve => {
    child.once('error', error => {
      portal.exit = error.message;
      resolve();
    });
    child.once('exit', (code, signal) => {
      portal.exit = `Development server exited (${signal ?? code}).`;
      resolve();
    });
  });
  return portal;
}

function signalGroup(pid, signal) {
  if (!pid) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

async function stopPortal(portal) {
  if (!portal) return;
  signalGroup(portal.pid, 'SIGTERM');
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (!signalGroup(portal.pid, 0)) break;
    await delay(100);
  }
  signalGroup(portal.pid, 'SIGKILL');
  await portal.done;
}

async function probe(url, signal, read) {
  try {
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
    });
    if (response.ok) return await read(response);
    await response.body?.cancel();
  } catch {
    // A development process can be temporarily unavailable while starting.
  }
  return undefined;
}

async function waitFor(portal, signal, check, description, timeout = Infinity) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (portal.exit) throw new Error(portal.exit);
    const result = await check();
    if (result) return result;
    await delay(300, undefined, { signal });
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function run(profile) {
  const interruption = new AbortController();
  const { signal } = interruption;
  const interrupt = () => interruption.abort();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  let portal;
  const appUrl = `http://${host}:${profile.appPort}/`;
  const wizardUrl = `http://${host}:${profile.backendPort}${setupPath}`;
  const status = () => probe(`${wizardUrl}/status`, signal, res => res.json());
  const frontend = () =>
    probe(appUrl, signal, async res => {
      await res.body?.cancel();
      return true;
    });

  try {
    await checkPorts(profile.appPort, profile.backendPort);
    portal = startPortal(profile);
    const initial = await waitFor(
      portal,
      signal,
      async () => {
        const current = await status();
        return ['setup', 'running'].includes(current?.state)
          ? current
          : undefined;
      },
      'Portal startup',
      startupTimeout,
    );

    if (initial.state === 'setup') {
      const enrollment = JSON.parse(
        await fs.readFile(
          path.join(profile.directory, 'enrollment.json'),
          'utf8',
        ),
      );
      console.log(`\nWizard: ${wizardUrl}`);
      console.log(`Enrollment token: ${enrollment.token}`);
      console.log(
        `OAuth callback: http://${host}:${profile.backendPort}/api/auth/rhaap/handler/frame\n`,
      );
      const revision = await waitFor(
        portal,
        signal,
        async () => {
          const current = await status();
          return current?.state === 'pending-restart' && current.revision;
        },
        'a saved setup revision',
      );

      console.log(`Restarting the local Portal for revision ${revision}.`);
      await stopPortal(portal);
      signal.throwIfAborted();
      portal = startPortal(profile);
      await waitFor(
        portal,
        signal,
        async () => {
          const current = await status();
          return current?.state === 'running' && current.revision === revision;
        },
        `revision ${revision}`,
        startupTimeout,
      );
    }
    await waitFor(
      portal,
      signal,
      frontend,
      'the Portal frontend',
      startupTimeout,
    );
    console.log(`Portal ready: ${appUrl}`);
    await new Promise(resolve => {
      if (signal.aborted) resolve();
      else {
        signal.addEventListener('abort', resolve, { once: true });
        portal.done.then(resolve);
      }
    });
    if (!signal.aborted) throw new Error(portal.exit);
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await stopPortal(portal);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      'app-port': { type: 'string' },
      'backend-port': { type: 'string' },
      resume: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(
      'yarn start:fresh [--app-port PORT] [--backend-port PORT]\nyarn start:fresh --resume PROFILE_DIRECTORY',
    );
    return;
  }
  if (values.resume && (values['app-port'] || values['backend-port'])) {
    throw new Error('A resumed profile uses its original ports.');
  }
  const profile = values.resume
    ? await resumeProfile(values.resume)
    : await createProfile(
        parsePort(values['app-port'], 3000),
        parsePort(values['backend-port'], 7007),
      );
  console.log(`Local profile: ${profile.directory}`);
  try {
    await run(profile);
  } finally {
    console.log(
      `Profile kept at ${profile.directory}\nResume: yarn start:fresh --resume ${JSON.stringify(profile.directory)}`,
    );
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
