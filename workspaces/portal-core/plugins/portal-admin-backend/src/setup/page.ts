import { SETUP_PATH, type LocalSetup } from './config';

export type SetupPageSettings = {
  enabled: boolean;
  pendingRestart?: boolean;
  revision?: string;
  wizard?: LocalSetup['wizard'];
};

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function wizardForm(wizard: NonNullable<LocalSetup['wizard']>) {
  return `<form data-setup-wizard>
    <p data-progress>Step 1 of 4</p>
    <section data-step>
      <h2 tabindex="-1">Connect to AAP</h2>
      <label>AAP URL <input name="baseUrl" type="url" required></label>
      <label>Service token <input name="token" type="password" autocomplete="off" required></label>
      <label>OAuth client ID <input name="clientId" required></label>
      <label>OAuth client secret <input name="clientSecret" type="password" autocomplete="off" required></label>
      <button type="button" data-connect>Check connection</button>
    </section>
    <section data-step hidden>
      <h2 tabindex="-1">Confirm the portal URL</h2>
      <p>The deployment sets the portal URL to <code>${escapeHtml(wizard.appUrl)}</code>.</p>
      <p>Register this callback in the AAP OAuth application.</p>
      <p><code>${escapeHtml(wizard.callbackUrl)}</code></p>
      <button type="button" data-back>Back</button>
      <button type="button" data-confirm>Confirm URL</button>
    </section>
    <section data-step hidden>
      <h2 tabindex="-1">Select AAP organizations</h2>
      <div data-organizations></div>
      <button type="button" data-back>Back</button>
      <button type="button" data-review>Review</button>
    </section>
    <section data-step hidden>
      <h2 tabindex="-1">Apply and test</h2>
      <p>${wizard.localDev ? 'Save the connection and selected organizations. The local Portal will restart automatically.' : 'Save the connection and selected organizations. Restart the portal, then sign in with an AAP administrator to complete setup.'}</p>
      <button type="button" data-back>Back</button>
      <button type="submit">${wizard.localDev ? 'Save and restart' : 'Save settings for restart'}</button>
    </section>
  </form>
  <form method="post" action="${SETUP_PATH}/end">
    <button type="submit">End setup session</button>
  </form>`;
}

const claimForm = `
  <p>Enter the enrollment token provisioned by your local operator.</p>
  <form method="post" action="${SETUP_PATH}/claim">
    <label>Enrollment token <input name="token" type="password" autocomplete="off" required></label>
    <button type="submit">Claim setup</button>
  </form>`;

function validationForm(applyEnabled: boolean) {
  return `
  <p>Check the format of your AAP connection settings.</p>
  <form method="post" action="${SETUP_PATH}/validate">
    <p><label>AAP URL <input name="baseUrl" type="url" required></label></p>
    <p><label>Service token <input name="token" type="password" autocomplete="off" required></label></p>
    <p><label>OAuth client ID <input name="clientId" required></label></p>
    <p><label>OAuth client secret <input name="clientSecret" type="password" autocomplete="off" required></label></p>
    <button type="submit">Validate settings</button>
    ${
      applyEnabled
        ? `<input type="hidden" name="expectedRevision" value="">
      <button type="submit" formaction="${SETUP_PATH}/apply">Save settings for restart</button>`
        : ''
    }
  </form>
  <form method="post" action="${SETUP_PATH}/end">
    <button type="submit">End setup session</button>
  </form>`;
}

/** Messages passed to this page are server-owned strings. */
export function setupPage(
  active: boolean,
  message?: string,
  settings?: SetupPageSettings,
  styleNonce?: string,
) {
  const wizard = settings?.enabled ? settings.wizard : undefined;
  if (wizard?.localDev) {
    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    ${styleNonce ? `<meta property="csp-nonce" nonce="${escapeHtml(styleNonce)}">` : ''}
    <title>Portal setup</title>
    <link rel="stylesheet" href="${SETUP_PATH}/wizard.css">
    <script defer src="${SETUP_PATH}/wizard.js"></script>
  </head>
  <body>
    <div id="portal-setup" data-claimed="${active}" data-pending="${Boolean(settings?.pendingRestart)}" data-revision="${escapeHtml(settings?.revision ?? '')}" data-app-url="${escapeHtml(wizard.appUrl)}" data-message="${escapeHtml(message ?? '')}"></div>
  </body>
</html>`;
  }
  let form = '';
  if (!settings?.pendingRestart) {
    if (!active) form = claimForm;
    else
      form = wizard
        ? wizardForm(wizard)
        : validationForm(settings?.enabled ?? false);
  }
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Portal setup</title>
    ${wizard ? `<link rel="stylesheet" href="${SETUP_PATH}/wizard.css"><script defer src="${SETUP_PATH}/wizard.js"></script>` : ''}
  </head>
  <body>
    <main>
      <h1>Portal setup</h1>
      <p role="status" data-status>${message ? escapeHtml(message) : ''}</p>
      ${form}
      ${wizard ? `<div data-pending-restart${wizard.localDev ? ' data-local-dev' : ''}${settings?.revision ? ` data-revision="${escapeHtml(settings.revision)}"` : ''}${settings?.pendingRestart ? '' : ' hidden'}><a hidden href="${escapeHtml(wizard.appUrl)}">Open portal sign-in</a></div>` : ''}
    </main>
  </body>
</html>`;
}
