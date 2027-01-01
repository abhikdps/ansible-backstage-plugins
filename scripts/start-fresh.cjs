const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { parseArgs } = require('node:util');
const { ConfigSources, FileConfigSource } = require('@backstage/config-loader');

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

async function profileSqliteDatabase(directory, filename) {
  await writePrivate(path.join(directory, filename), '').catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  return { connection: { directory, filename } };
}

async function replaceProfileConfig(file, config) {
  const replacement = `${file}.${randomBytes(6).toString('hex')}`;
  try {
    await writeJson(replacement, config);
    await fs.rename(replacement, file);
  } finally {
    await fs.rm(replacement, { force: true });
  }
}

async function createProfile(appPort, backendPort, baseConfig) {
  if (baseConfig) await fs.access(baseConfig);
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'portal-fresh-'));
  const appUrl = `http://${host}:${appPort}`;
  const backendUrl = `http://${host}:${backendPort}`;
  const database = path.join(directory, 'portal-admin.sqlite');
  const credentialFile = path.join(directory, 'enrollment.json');
  const profile = {
    appPort,
    backendPort,
    ...(baseConfig && { baseConfig }),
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
          auth: await profileSqliteDatabase(directory, 'auth.sqlite'),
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
  let changed = false;
  const databases = (config.backend.database.plugin ??= {});
  if (databases.auth === undefined) {
    databases.auth = await profileSqliteDatabase(directory, 'auth.sqlite');
    changed = true;
  }
  // Remove the exact discovery override written by the original launcher.
  if (
    Array.isArray(packages?.include) &&
    packages.include.length === 0 &&
    Object.keys(packages).length === 1
  ) {
    delete config.app.packages;
    changed = true;
  }
  if (changed) await replaceProfileConfig(configFile, config);
  return { ...profile, directory };
}

function startPortal(profile, frontendConfig) {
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
      ...(frontendConfig ? ['--config', frontendConfig] : []),
      ...profileConfigs(profile).flatMap(file => ['--config', file]),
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
        PORTAL_SUPERVISED_RESTART: '1',
        APP_CONFIG_ansible_portal_authLifecycle_enabled: 'true',
        APP_CONFIG_ansible_portal_authLifecycle_sameTab: 'true',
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

function profileConfigs(profile) {
  return [
    profile.baseConfig ?? path.join(repo, 'app-config.yaml'),
    path.join(profile.directory, 'app-config.json'),
  ];
}

async function provisionLiveSyncCatalog(profile) {
  const files = profileConfigs(profile);
  const effective = await ConfigSources.toConfig(
    ConfigSources.merge(
      files.map(file => FileConfigSource.create({ path: file, watch: false })),
    ),
  );
  effective.close();
  // The bundled sync contributors use live apply with a persistent catalog.
  if (effective.getOptionalBoolean('ansible.portal.settings.enabled') !== true)
    return;

  const database = effective.getConfig('backend.database');
  const baseClient = database.getString('client');
  const client =
    database.getOptionalString('plugin.catalog.client') ?? baseClient;
  if (!['better-sqlite3', 'sqlite3'].includes(client)) return;

  // Backstage inherits the base SQLite connection when the driver is the same.
  const filename = connection =>
    typeof connection === 'string' ? connection : connection?.filename;
  const catalogFile = filename(
    database.getOptional('plugin.catalog.connection'),
  );
  const inheritedFile =
    client === baseClient
      ? filename(database.getOptional('connection'))
      : undefined;
  const configuredFile = catalogFile ?? inheritedFile;
  const usesMemory =
    typeof configuredFile === 'string' &&
    (!configuredFile ||
      configuredFile.includes(':memory:') ||
      /[?&]mode=memory(?:&|$)/.test(configuredFile));
  if (!usesMemory) return;

  const configFile = files[1];
  const config = JSON.parse(await fs.readFile(configFile, 'utf8'));
  const databases = (config.backend.database.plugin ??= {});
  const { connection } = await profileSqliteDatabase(
    profile.directory,
    'catalog.sqlite',
  );
  const existingConnection = databases.catalog?.connection;
  databases.catalog = {
    ...databases.catalog,
    connection: {
      ...(typeof existingConnection === 'object' && existingConnection),
      ...connection,
    },
  };
  await replaceProfileConfig(configFile, config);
}

function signalGroup(pid, signal) {
  if (!pid) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH' || (signal === 0 && error.code === 'EPERM'))
      return false;
    throw error;
  }
}

async function stopPortal(portal) {
  if (!portal) return;
  if (signalGroup(portal.pid, 0)) signalGroup(portal.pid, 'SIGTERM');
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (!signalGroup(portal.pid, 0)) break;
    await delay(100);
  }
  if (signalGroup(portal.pid, 0)) signalGroup(portal.pid, 'SIGKILL');
  const exited = await Promise.race([
    portal.done.then(() => true),
    delay(5000, false, { ref: false }),
  ]);
  if (!exited) throw new Error('The local Portal processes did not stop.');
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

async function run(profile, supervisor, restoreSignIn) {
  const interruption = new AbortController();
  const { signal } = interruption;
  const interrupt = () => interruption.abort();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  let portal;
  let frontendDirectory;
  const appUrl = `http://${host}:${profile.appPort}/`;
  const backendUrl = `http://${host}:${profile.backendPort}`;
  const wizardUrl = `${backendUrl}${setupPath}`;
  const status = () => probe(`${wizardUrl}/status`, signal, res => res.json());
  const frontend = () =>
    probe(appUrl, signal, async res => {
      await res.body?.cancel();
      return true;
    });

  const waitForFrontend = () =>
    waitFor(portal, signal, frontend, 'the Portal frontend', startupTimeout);

  async function launch() {
    const frontend = await supervisor.frontendConfig();
    let file;
    if (frontend) {
      frontendDirectory ??= await fs.mkdtemp(
        path.join(profile.directory, '.frontend-'),
      );
      file = path.join(
        frontendDirectory,
        `${randomBytes(6).toString('hex')}.json`,
      );
      await writeJson(file, frontend);
    }
    return startPortal(profile, file);
  }

  async function startRevision(revision) {
    signal.throwIfAborted();
    await checkPorts(profile.appPort, profile.backendPort);
    portal = await launch();
    const current = await waitFor(
      portal,
      signal,
      async () => {
        const running = await status();
        return running?.state === 'running' &&
          running.revision === revision &&
          (await frontend())
          ? running
          : undefined;
      },
      `revision ${revision}`,
      startupTimeout,
    );
    return current.revision;
  }

  async function restore(restart) {
    console.log(
      `Restoring previous Portal revision ${restart.previousRevision}.`,
    );
    try {
      const revision = await startRevision(restart.previousRevision);
      await supervisor.transition(restart, 'rolled-back');
      console.log(`Portal rollback complete: ${revision}.`);
      return revision;
    } catch (error) {
      if (signal.aborted) throw error;
      await supervisor.transition(restart, 'failed');
      throw new Error(
        `The previous revision could not start. Use the local offline recovery instructions. ${error.message}`,
      );
    }
  }

  async function activate(queued) {
    await delay(Math.max(0, queued.startAfter - Date.now()), undefined, {
      signal,
    });
    const restart = await supervisor.transition(queued, 'starting');
    console.log(
      `Restarting the local Portal for revision ${restart.revision}.`,
    );
    await stopPortal(portal);
    portal = undefined;
    try {
      const revision = await startRevision(restart.revision);
      await supervisor.transition(restart, 'applied');
      console.log(`Portal revision ${revision} is running.`);
      return revision;
    } catch (error) {
      if (signal.aborted) throw error;
      console.error(
        `The candidate revision ${restart.revision} failed to start. ${error.message}`,
      );
      await stopPortal(portal);
      portal = undefined;
      return restore(await supervisor.transition(restart, 'restoring'));
    }
  }

  async function startProfile() {
    const pending = await supervisor.read();
    if (pending?.state === 'queued') return activate(pending);
    if (pending?.state === 'starting') {
      console.log('Recovering an interrupted Portal restart.');
      return restore(await supervisor.transition(pending, 'restoring'));
    }
    if (pending?.state === 'restoring') return restore(pending);

    portal = await launch();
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
      portal = undefined;
      return startRevision(revision);
    }
    await waitForFrontend();
    return initial.revision;
  }

  try {
    await checkPorts(profile.appPort, profile.backendPort);
    if (restoreSignIn) {
      const revision = await supervisor.restoreSignIn();
      console.log(
        `Restoring revision ${revision} with a verified AAP sign-in.`,
      );
    }
    let running = await startProfile();
    console.log(`Portal ready: ${appUrl}`);
    let remembered;
    while (!signal.aborted) {
      if (portal.exit) throw new Error(portal.exit);
      if (running && running !== remembered) {
        const auth = await probe(
          `${backendUrl}/api/auth/rhaap/lifecycle`,
          signal,
          res => res.json(),
        );
        if (auth?.ready) {
          await supervisor.rememberSignIn(running);
          remembered = running;
        }
      }
      const restart = await supervisor.read();
      if (restart?.state === 'queued') running = await activate(restart);
      await delay(500, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    await stopPortal(portal);
    if (frontendDirectory)
      await fs.rm(frontendDirectory, { recursive: true, force: true });
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      'app-port': { type: 'string' },
      'backend-port': { type: 'string' },
      'base-config': { type: 'string' },
      resume: { type: 'string' },
      'restore-aap-sign-in': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(
      'yarn start:fresh [--app-port PORT] [--backend-port PORT] [--base-config FILE]\nyarn start:fresh --resume PROFILE_DIRECTORY [--restore-aap-sign-in]',
    );
    return;
  }
  if (values.resume && (values['app-port'] || values['backend-port'])) {
    throw new Error('A resumed profile uses its original ports.');
  }
  if (values.resume && values['base-config']) {
    throw new Error('A resumed profile uses its original base configuration.');
  }
  if (values['restore-aap-sign-in'] && !values.resume) {
    throw new Error(
      'Restore a verified sign-in with --resume PROFILE_DIRECTORY.',
    );
  }
  await require('../workspaces/portal-core/plugins/portal-admin-backend/scripts/build-wizard.cjs')();
  const profile = values.resume
    ? await resumeProfile(values.resume)
    : await createProfile(
        parsePort(values['app-port'], 3000),
        parsePort(values['backend-port'], 7007),
        values['base-config'] ? path.resolve(values['base-config']) : undefined,
      );
  console.log(`Local profile: ${profile.directory}`);
  try {
    await provisionLiveSyncCatalog(profile);
    const backendRequire = createRequire(
      path.join(repo, 'workspaces/portal-core/packages/backend/package.json'),
    );
    const load = backendRequire('jiti').createJiti(__filename);
    const { withLocalSupervisor } = load(
      '../workspaces/portal-core/plugins/portal-admin-backend/src/settings/localSupervisor.ts',
    );
    const { portalSettingsRegistration } = load(
      '../workspaces/portal-core/packages/backend/src/settingsComposition.ts',
    );
    await withLocalSupervisor(
      profileConfigs(profile),
      {
        key: Buffer.from(profile.backendSecret, 'base64'),
        registration: portalSettingsRegistration,
      },
      supervisor => run(profile, supervisor, values['restore-aap-sign-in']),
    );
  } finally {
    console.log(
      `Profile kept at ${profile.directory}\nResume: yarn start:fresh --resume ${JSON.stringify(profile.directory)}`,
    );
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { provisionLiveSyncCatalog };
