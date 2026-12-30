#!/usr/bin/env node
const { constants } = require('node:fs');
const { open } = require('node:fs/promises');
const { parseArgs } = require('node:util');
const { parseDocument, stringify } = require('yaml');

const usage = `Usage: portal-settings <command> [options]

Commands:
  status
  inspect [--section ID ...]
  export [--section ID ...]
  plan -f FILE [--secrets-file FILE]
  apply -f FILE --expect-revision REVISION [--secrets-file FILE] [--restart]
  clear --section ID --field NAME [--field NAME ...] --expect-revision REVISION
  setup -f PRIVATE_FILE --enrollment-file FILE --confirm-setup

Use --url URL or PORTAL_SETTINGS_URL to select the Portal backend.
Use --token-file PRIVATE_FILE or PORTAL_SETTINGS_TOKEN for admin commands.
Use 'none' for the expected revision of a complete deployment-file baseline.
For offline recovery, use the deployment's settings:recover command.`;

const commands = {
  status: [],
  inspect: ['section'],
  export: ['section'],
  plan: ['file', 'secrets-file'],
  apply: ['file', 'secrets-file', 'expect-revision', 'restart'],
  clear: ['section', 'field', 'expect-revision'],
  setup: ['file', 'enrollment-file', 'confirm-setup'],
};

function mapping(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a settings mapping.');
  }
  return value;
}

async function readInput(path, limit, privateFile = false) {
  if (!path) throw new Error('Supply the required input file.');
  const file = await open(
    path,
    constants.O_RDONLY |
      constants.O_NONBLOCK |
      (privateFile ? constants.O_NOFOLLOW : 0),
  ).catch(() => {
    throw new Error('Could not open the requested input file.');
  });
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size > limit ||
      (privateFile && (stat.mode & 0o077 || stat.uid !== process.getuid?.()))
    ) {
      throw new Error(
        privateFile
          ? 'Use a private input file owned by the current user.'
          : 'Use a regular settings file no larger than 64 KiB.',
      );
    }
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit) throw new Error('The input file is too large.');
    return buffer.subarray(0, size).toString('utf8');
  } finally {
    await file.close();
  }
}

async function readYaml(path, privateFile = false) {
  const input = await readInput(path, 65536, privateFile);
  try {
    const document = parseDocument(input, {
      strict: true,
      uniqueKeys: true,
      stringKeys: true,
    });
    if (document.errors.length || document.warnings.length) throw new Error();
    return mapping(document.toJS({ maxAliasCount: 0 }));
  } catch {
    throw new Error(
      'Use a valid YAML mapping without duplicate keys, custom tags, or aliases.',
    );
  }
}

function portalUrl(input) {
  const url = new URL(input ?? 'http://127.0.0.1:7007');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
  ) {
    throw new Error(
      'Use a Portal backend HTTPS origin or an HTTP loopback origin.',
    );
  }
  return url;
}

async function request(base, path, { body, headers, method = 'POST' } = {}) {
  const response = await fetch(new URL('/api/portal-admin/' + path, base), {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...headers,
    },
    body: body && JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
  }).catch(() => {
    throw new Error('The Portal settings API could not be reached.');
  });
  const data = await response.json().catch(() => undefined);
  if (!response.ok || !data) {
    const message =
      typeof data?.message === 'string'
        ? data.message
        : 'The Portal settings API rejected the request.';
    throw new Error(`HTTP ${response.status}: ${message}`);
  }
  return { data, headers: response.headers };
}

async function setup(base, flags) {
  if (!flags['confirm-setup'])
    throw new Error('Confirm initial setup explicitly with --confirm-setup.');
  const manifest = await readYaml(flags.file, true);
  if (
    manifest.version !== 1 ||
    Object.keys(manifest).some(key => !['version', 'sections'].includes(key))
  ) {
    throw new Error('Use a version 1 setup manifest with a sections mapping.');
  }
  const draft = mapping(manifest.sections);
  let token;
  try {
    token = JSON.parse(
      await readInput(flags['enrollment-file'], 4096, true),
    ).token;
  } catch {
    throw new Error('Supply a private enrollment file with a valid token.');
  }
  if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token))
    throw new Error('Supply a valid enrollment token.');
  const origin = { Origin: base.origin };
  const claim = await request(base, 'setup/claim', {
    headers: origin,
    body: { token },
  });
  const cookie = claim.headers
    .getSetCookie()
    .find(value => value.startsWith('portal-setup-session='))
    ?.split(';')[0];
  if (!cookie || !/^portal-setup-session=[\w-]{43}$/.test(cookie))
    throw new Error('The Portal did not issue a setup session.');
  const headers = { ...origin, Cookie: cookie };
  let applied = false;
  try {
    const { data } = await request(base, 'setup/contributions', {
      method: 'GET',
      headers,
    });
    for (const section of data.sections) {
      if (section.action && Object.hasOwn(draft, section.id)) {
        await request(base, 'setup/actions/' + encodeURIComponent(section.id), {
          headers,
          body: { draft },
        });
      }
    }
    await request(base, 'setup/review', { headers, body: { draft } });
    const result = await request(base, 'setup/apply', {
      headers,
      body: { expectedRevision: null, draft },
    });
    applied = true;
    return {
      revision: result.data.revision,
      pendingRestart: result.data.pendingRestart,
    };
  } finally {
    if (!applied)
      await request(base, 'setup/end', { headers, body: {} }).catch(() => {});
  }
}

async function main(argv) {
  const [command, ...args] = argv;
  if (
    !command ||
    command === 'help' ||
    command === '--help' ||
    args.includes('--help')
  ) {
    process.stdout.write(usage + '\n');
    return;
  }
  if (!Object.hasOwn(commands, command))
    throw new Error('Unknown command. See portal-settings --help.');
  const { values: flags } = parseArgs({
    args,
    options: {
      url: { type: 'string' },
      'token-file': { type: 'string' },
      file: { type: 'string', short: 'f' },
      'secrets-file': { type: 'string' },
      'expect-revision': { type: 'string' },
      section: { type: 'string', multiple: true },
      field: { type: 'string', multiple: true },
      restart: { type: 'boolean' },
      'enrollment-file': { type: 'string' },
      'confirm-setup': { type: 'boolean' },
    },
  });
  const common = command === 'setup' ? ['url'] : ['url', 'token-file'];
  if (
    Object.keys(flags).some(
      key => ![...common, ...commands[command]].includes(key),
    )
  ) {
    throw new Error(
      'Unsupported option for this command. See portal-settings --help.',
    );
  }
  const base = portalUrl(flags.url ?? process.env.PORTAL_SETTINGS_URL);
  if (command === 'setup') {
    process.stdout.write(
      JSON.stringify(await setup(base, flags), null, 2) + '\n',
    );
    return;
  }
  const body = {};
  if (['inspect', 'export'].includes(command) && flags.section)
    body.sections = flags.section;
  if (['plan', 'apply'].includes(command)) {
    body.manifest = await readYaml(flags.file);
    if (flags['secrets-file'])
      body.secrets = await readYaml(flags['secrets-file'], true);
  }
  if (['apply', 'clear'].includes(command)) {
    if (!flags['expect-revision'])
      throw new Error('Supply the expected revision with --expect-revision.');
    body.expectedRevision =
      flags['expect-revision'] === 'none' ? null : flags['expect-revision'];
    if (flags.restart) body.restartConfirmed = true;
  }
  if (command === 'clear') {
    if (flags.section?.length !== 1 || !flags.field?.length)
      throw new Error('Select one --section and one or more --field options.');
    body.sections = { [flags.section[0]]: flags.field };
  }
  const token = (
    flags['token-file']
      ? await readInput(flags['token-file'], 16384, true)
      : process.env.PORTAL_SETTINGS_TOKEN
  )?.trim();
  if (!token || /[^\x21-\x7e]/.test(token))
    throw new Error(
      'Supply a Backstage credential through --token-file or PORTAL_SETTINGS_TOKEN.',
    );
  const { data } = await request(base, 'configuration/v1/' + command, {
    body,
    headers: { Authorization: 'Bearer ' + token },
  });
  process.stdout.write(
    command === 'export'
      ? stringify(data)
      : JSON.stringify(data, null, 2) + '\n',
  );
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
