import type { SetupSettingsForm } from '@ansible/portal-extension-common';
import { SETUP_PATH, type LocalSetup } from './config';

export type SetupPageSettings = {
  enabled: boolean;
  pendingRestart?: boolean;
  deploymentRollout?: boolean;
  revision?: string;
  wizard?: LocalSetup['wizard'];
  legacyForm?: SetupSettingsForm;
};

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function validationForm(
  form: SetupSettingsForm | undefined,
  applyEnabled: boolean,
) {
  if (!form) return '';
  const inputs = Object.entries(form.schema.properties)
    .filter(
      ([name, field]) =>
        field.type === 'string' && !Object.hasOwn(form.locked, name),
    )
    .map(([name, field]) => {
      const inputType =
        field.type === 'string' && field.format === 'uri' ? 'url' : 'text';
      const type = form.secretFields?.includes(name) ? 'password' : inputType;
      const required = form.schema.required?.includes(name) ? 'required' : '';
      return `<p><label>${escapeHtml(field.title)} <input name="${escapeHtml(name)}" type="${type}" autocomplete="off" ${required}></label></p>`;
    })
    .join('');
  return `<form method="post" action="${SETUP_PATH}/validate">
    ${inputs}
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

export function setupPage(
  active: boolean,
  message?: string,
  settings?: SetupPageSettings,
  styleNonce?: string,
) {
  const wizard = settings?.enabled ? settings.wizard : undefined;
  if (wizard) {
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
    <div id="portal-setup" data-claimed="${active}" data-pending="${Boolean(settings?.pendingRestart)}" data-revision="${escapeHtml(settings?.revision ?? '')}" data-app-url="${escapeHtml(wizard.appUrl)}" data-local-dev="${wizard.localDev}" data-deployment-rollout="${Boolean(settings?.deploymentRollout)}" data-save-label="${wizard.localDev || settings?.deploymentRollout ? 'Save and restart' : 'Save settings for restart'}" data-message="${escapeHtml(message ?? '')}"></div>
  </body>
</html>`;
  }
  const claim = `<form method="post" action="${SETUP_PATH}/claim">
    <label>Enrollment token <input name="token" type="password" autocomplete="off" required></label>
    <button type="submit">Claim setup</button>
  </form>`;
  const form = active
    ? validationForm(settings?.legacyForm, settings?.enabled ?? false)
    : claim;
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Portal setup</title></head>
  <body><main><h1>Portal setup</h1>
    <p role="status">${message ? escapeHtml(message) : ''}</p>
    ${settings?.pendingRestart ? '' : form}
  </main></body>
</html>`;
}
