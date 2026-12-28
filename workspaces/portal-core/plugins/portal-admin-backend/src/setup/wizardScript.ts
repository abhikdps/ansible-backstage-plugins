export const wizardScript = String.raw`
const wizard = document.querySelector('[data-setup-wizard]');
const pending = document.querySelector('[data-pending-restart]');
const status = document.querySelector('[data-status]');
const base = '/api/portal-admin/setup';
const localDev = pending?.hasAttribute('data-local-dev');

async function request(path, body) {
  const response = await fetch(base + path, {
    headers: { Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) },
    credentials: 'same-origin',
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.message || 'The setup request could not be completed.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function waitForRestart(revision) {
  const deadline = Date.now() + 240_000;
  async function check() {
    try {
      const running = await request('/status');
      if (running.state === 'running' && (!revision || running.revision === revision)) {
        status.textContent = 'The saved configuration is running. Open the portal to test AAP sign-in.';
        pending.querySelector('a').hidden = false;
        return;
      }
    } catch {
      // The backend can be temporarily unavailable during restart.
    }
    if (localDev && Date.now() >= deadline) {
      status.textContent = 'The Portal did not report the saved configuration. Check the terminal for startup or recovery details.';
      return;
    }
    setTimeout(check, 2500);
  }
  setTimeout(check, 2500);
}

if (pending && !pending.hidden) waitForRestart(pending.dataset.revision);

if (wizard) {
  const steps = Array.from(wizard.querySelectorAll('[data-step]'));
  const fields = wizard.elements;
  const choices = wizard.querySelector('[data-organizations]');
  const progress = wizard.querySelector('[data-progress]');
  let current = 0;
  let busy = false;
  let policy = {};

  const show = index => {
    current = index;
    steps.forEach((step, position) => { step.hidden = position !== index; });
    progress.textContent = 'Step ' + (index + 1) + ' of ' + steps.length;
    steps[index].querySelector('h2').focus();
  };
  const connection = () => Object.fromEntries(
    ['baseUrl', 'token', 'clientId', 'clientSecret'].map(name => [name, fields.namedItem(name).value]),
  );
  const selected = () => Array.from(choices.querySelectorAll('input:checked')).map(input => Number(input.value));
  const buttons = Array.from(wizard.querySelectorAll('button'));
  async function run(action) {
    if (busy) return;
    busy = true;
    status.textContent = '';
    buttons.forEach(button => { button.disabled = true; });
    try { await action(); }
    catch (error) { status.textContent = error.message || 'Setup could not continue.'; }
    finally {
      buttons.forEach(button => { button.disabled = false; });
      busy = false;
    }
  }

  wizard.querySelector('[data-connect]').addEventListener('click', () => run(async () => {
    if (!Array.from(steps[0].querySelectorAll('input')).every(input => input.reportValidity())) return;
    const result = await request('/discover', connection());
    policy = result.policy;
    choices.replaceChildren();
    const locked = policy.lockedOrgs && (policy.multiOrgEnabled === false ? policy.lockedOrgs.slice(0, 1) : policy.lockedOrgs);
    for (const org of result.organizations) {
      const input = document.createElement('input');
      input.type = policy.multiOrgEnabled === false ? 'radio' : 'checkbox';
      input.name = 'organization';
      input.value = org.id;
      input.checked = Boolean(locked?.includes(org.name.toLowerCase()));
      input.disabled = Boolean(locked);
      const label = document.createElement('label');
      label.append(input, ' ' + org.name);
      choices.append(label);
    }
    show(1);
  }));

  wizard.querySelector('[data-confirm]').addEventListener('click', () => show(2));
  wizard.querySelector('[data-review]').addEventListener('click', () => {
    if (!selected().length) { status.textContent = 'Select an AAP organization.'; return; }
    status.textContent = '';
    show(3);
  });
  wizard.querySelectorAll('[data-back]').forEach(button => button.addEventListener('click', () => {
    status.textContent = '';
    show(current - 1);
  }));
  wizard.addEventListener('submit', event => {
    event.preventDefault();
    if (current !== 3) return;
    run(async () => {
      let result;
      try {
        result = await request('/apply', { ...connection(), organizations: selected(), expectedRevision: null });
      } catch (error) {
        if (!localDev || error.status) throw error;
        // A committed save can restart the backend while this tab is waiting.
        const observed = await request('/status').catch(() => undefined);
        if (observed?.state === 'setup') throw error;
        result = observed;
      }
      wizard.reset();
      wizard.hidden = true;
      pending.hidden = false;
      status.textContent = localDev
        ? 'Waiting for the local Portal to restart…'
        : 'Settings saved. Restart the portal to load the selected revision.';
      waitForRestart(result?.revision);
    });
  });
}
`;
