import { SETUP_PATH } from './config';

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
  settings?: { enabled: boolean; pendingRestart?: boolean },
) {
  let form = '';
  if (!settings?.pendingRestart) {
    form = active ? validationForm(settings?.enabled ?? false) : claimForm;
  }
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Portal setup</title>
  </head>
  <body>
    <main>
      <h1>Portal setup</h1>
      ${message ? `<p role="status">${message}</p>` : ''}
      ${form}
    </main>
  </body>
</html>`;
}
