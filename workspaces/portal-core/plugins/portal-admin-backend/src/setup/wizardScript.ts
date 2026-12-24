export const wizardScript = String.raw`
const wizard = document.querySelector('[data-setup-wizard]');
const pending = document.querySelector('[data-pending-restart]');
const status = document.querySelector('[data-status]');
const base = '/api/portal-admin/setup';

async function request(path, body) {
  const response = await fetch(base + path, {
    headers: { Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) },
    credentials: 'same-origin',
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || 'The setup request could not be completed.');
  return data;
}

function waitForRestart(revision) {
  const timer = setInterval(async () => {
    try {
      const running = await request('/status');
      if (running.state === 'running' && (!revision || running.revision === revision)) {
        clearInterval(timer);
        status.textContent = 'The saved configuration is running. Open the portal to test AAP sign-in.';
        pending.querySelector('a').hidden = false;
      }
    } catch {
      // The backend can be temporarily unavailable during restart.
    }
  }, 2500);
}

if (pending && !pending.hidden) waitForRestart();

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
      const result = await request('/apply', { ...connection(), organizations: selected(), expectedRevision: null });
      wizard.reset();
      wizard.hidden = true;
      pending.hidden = false;
      status.textContent = 'Settings saved. Restart the portal to load the selected revision.';
      waitForRestart(result.revision);
    });
  });
}
`;
