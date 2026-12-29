// eslint-disable-next-line @backstage/no-undeclared-imports -- Bundled into the standalone browser asset at build time.
import { useEffect, useRef, useState, type FormEvent } from 'react';
// eslint-disable-next-line @backstage/no-undeclared-imports -- Bundled into the standalone browser asset at build time.
import { createRoot } from 'react-dom/client';
import {
  Accordion,
  AccordionPanel,
  AccordionTrigger,
  Alert,
  Button,
  Card,
  CardBody,
  CardHeader,
  Flex,
  Link,
  Text,
} from '@backstage/ui';
import type { SetupSettingsForm } from '@ansible/portal-extension-common';
import { Fields, ReviewFields, SecretField } from './Fields';
import './wizard.css';

type Values = Record<string, unknown>;
type Organization = { id: number; name: string };
type Discovery = {
  organizations: Organization[];
  policy: { lockedOrgs?: string[]; multiOrgEnabled?: boolean };
};
type Catalog = {
  sections: SetupSettingsForm[];
  appUrl: string;
  callbackUrl: string;
};
const base = '/api/portal-admin/setup';
const aapId = 'ansible.aap-connection';

class SetupError extends Error {}

async function request<T>(
  path: string,
  body?: object,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(base + path, {
    headers: {
      Accept: 'application/json',
      ...(body && { 'Content-Type': 'application/json' }),
    },
    credentials: 'same-origin',
    signal,
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) {
    throw new SetupError(
      result.message ?? 'The setup request could not be completed.',
    );
  }
  return result;
}

function Pending({ revision, appUrl }: { revision: string; appUrl: string }) {
  const [status, setStatus] = useState(
    'Waiting for the local Portal to restart…',
  );
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const deadline = Date.now() + 240_000;
    let retry: ReturnType<typeof setTimeout>;
    async function check() {
      const current = await request<{ revision?: string; state: string }>(
        '/status',
        undefined,
        controller.signal,
      ).catch(() => undefined);
      if (controller.signal.aborted) return;
      if (
        current?.state === 'running' &&
        (!revision || current.revision === revision)
      ) {
        setStatus('The saved configuration is running.');
        setReady(true);
      } else if (Date.now() >= deadline) {
        setStatus(
          'The Portal did not report the saved configuration. Check the terminal for startup or recovery details.',
        );
      } else {
        retry = setTimeout(check, 1000);
      }
    }
    retry = setTimeout(check, 1000);
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [revision]);
  return (
    <Flex direction="column" gap="3">
      <Text role="status">{status}</Text>
      {ready && <Link href={appUrl}>Open portal sign-in</Link>}
    </Flex>
  );
}

function managedOrganizationCount(policy: Discovery['policy']) {
  const count = policy.lockedOrgs?.length ?? 0;
  return policy.multiOrgEnabled === false ? Math.min(count, 1) : count;
}

function OrgChoices({
  discovery,
  selection,
  onChange,
}: {
  discovery: Discovery;
  selection: number[];
  onChange: (ids: number[]) => void;
}) {
  const { organizations, policy } = discovery;
  const single = policy.multiOrgEnabled === false;
  const locked = Boolean(policy.lockedOrgs);
  const incompleteScope = managedOrganizationCount(policy) > selection.length;
  return (
    <fieldset className="setup-orgs">
      <legend>
        {single ? 'Choose one organization' : 'Available organizations'}
      </legend>
      {locked && (
        <Alert status="info">
          Organization scope is managed by deployment configuration.
        </Alert>
      )}
      {!organizations.length && (
        <Alert status="warning">
          The service token has access to no organizations.
        </Alert>
      )}
      {incompleteScope && organizations.length > 0 && (
        <Alert status="warning">
          The service token cannot access the deployment-managed organization
          scope.
        </Alert>
      )}
      <div className="setup-org-list">
        {organizations.map(({ id, name }) => (
          <label key={id} className="setup-org-choice">
            <input
              type={single ? 'radio' : 'checkbox'}
              name="aap-organization"
              checked={selection.includes(id)}
              disabled={locked}
              onChange={event => {
                if (single) onChange([id]);
                else if (event.currentTarget.checked)
                  onChange([...selection, id]);
                else onChange(selection.filter(value => value !== id));
              }}
            />
            <span>{name}</span>
          </label>
        ))}
      </div>
      <Text role="status">
        {selection.length}{' '}
        {selection.length === 1 ? 'organization' : 'organizations'} selected
      </Text>
      {selection.length > 100 && (
        <Alert status="warning">Select at most 100 organizations.</Alert>
      )}
    </fieldset>
  );
}

const steps = [
  { title: 'AAP connection', heading: 'Connect to AAP' },
  { title: 'Organizations', heading: 'Select AAP organizations' },
  { title: 'Plugin settings', heading: 'Configure plugin settings' },
  { title: 'Review and apply', heading: 'Review your setup' },
];

function Wizard({ catalog }: { catalog: Catalog }) {
  const [step, setStep] = useState(0);
  const [reached, setReached] = useState(0);
  const [values, setValues] = useState<Record<string, Values>>({});
  const [discovery, setDiscovery] = useState<Discovery>();
  const [selection, setSelection] = useState<number[]>([]);
  const [revision, setRevision] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const requestRunning = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const aap = catalog.sections.find(form => form.id === aapId)!;
  const additional = catalog.sections.filter(form => form.id !== aapId);
  const tlsFields = ['checkSSL', 'oauthCheckSSL'];
  const filterConnectionFields = (tls: boolean): SetupSettingsForm => ({
    ...aap,
    schema: {
      ...aap.schema,
      properties: Object.fromEntries(
        Object.entries(aap.schema.properties).filter(
          ([name]) => tlsFields.includes(name) === tls,
        ),
      ),
    },
  });
  const connection = values[aap.id] ?? {};
  const changedForms = additional.filter(form =>
    Object.values(values[form.id] ?? {}).some(value => value !== undefined),
  );

  useEffect(() => {
    heading.current?.focus();
  }, [step]);

  function goTo(index: number) {
    setError('');
    setStep(index);
    setReached(prior => Math.max(prior, index));
  }

  function edit(section: string, field: string, value: unknown) {
    if (section === aap.id) {
      setDiscovery(undefined);
      setReached(0);
    } else {
      setReached(prior => Math.min(prior, 2));
    }
    setValues(prior => ({
      ...prior,
      [section]: { ...prior[section], [field]: value },
    }));
  }

  function contributionValues() {
    return Object.fromEntries(
      additional
        .filter(form => values[form.id])
        .map(form => [form.id, values[form.id]]),
    );
  }

  async function run(action: () => Promise<void>) {
    if (requestRunning.current) return;
    requestRunning.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (problem) {
      setError(
        problem instanceof SetupError
          ? problem.message
          : 'Setup could not continue. Please try again.',
      );
    } finally {
      setBusy(false);
      requestRunning.current = false;
    }
  }

  async function checkConnection() {
    const result = await request<Discovery>('/discover', connection);
    setDiscovery(result);
    const scope = result.policy.lockedOrgs;
    const selected =
      result.policy.multiOrgEnabled === false ? scope?.slice(0, 1) : scope;
    setSelection(
      result.organizations
        .filter(org =>
          selected
            ? selected.includes(org.name.toLowerCase())
            : discovery && selection.includes(org.id),
        )
        .map(org => org.id),
    );
    goTo(1);
  }

  async function save() {
    let result;
    try {
      result = await request<{ revision: string }>('/apply', {
        ...connection,
        organizations: selection,
        contributions: contributionValues(),
        expectedRevision: null,
      });
    } catch (problem) {
      if (problem instanceof SetupError) throw problem;
      const observed = await request<{ state: string; revision?: string }>(
        '/status',
      ).catch(() => undefined);
      if (!observed?.revision || observed.state === 'setup') throw problem;
      result = { revision: observed.revision };
    }
    setValues({});
    setRevision(result.revision);
  }

  if (revision !== undefined)
    return <Pending revision={revision} appUrl={catalog.appUrl} />;
  return (
    <div className="setup-layout">
      <nav className="setup-nav" aria-label="Setup steps">
        <Text weight="bold">Portal setup</Text>
        <ol>
          {steps.map(({ title }, index) => (
            <li key={title}>
              <Button
                variant="tertiary"
                aria-current={index === step ? 'step' : undefined}
                isDisabled={busy || index > reached}
                onPress={() => goTo(index)}
              >
                <span className="setup-step-number" aria-hidden>
                  {index + 1}
                </span>
                {title}
              </Button>
            </li>
          ))}
        </ol>
      </nav>
      <Card className="setup-stage">
        <CardHeader>
          <Flex direction="column" gap="2">
            <Text color="secondary">
              Step {step + 1} of {steps.length}
            </Text>
            <h2 ref={heading} tabIndex={-1}>
              {steps[step].heading}
            </h2>
          </Flex>
        </CardHeader>
        <CardBody>
          <Flex direction="column" gap="4">
            {error && <Alert status="danger">{error}</Alert>}
            <fieldset
              disabled={busy}
              className="setup-fields"
              aria-label={steps[step].heading}
            >
              {step === 0 && (
                <Flex direction="column" gap="4">
                  <Text>
                    Use the AAP gateway and OAuth application for this Portal.
                  </Text>
                  <Fields
                    form={filterConnectionFields(false)}
                    values={connection}
                    onChange={(field, value) => edit(aap.id, field, value)}
                  />
                  <Accordion>
                    <AccordionTrigger title="OAuth callback and TLS" />
                    <AccordionPanel>
                      <Flex direction="column" gap="3">
                        <Text>
                          Register this exact callback URL in the AAP OAuth
                          application.
                        </Text>
                        <code>{catalog.callbackUrl}</code>
                        <Fields
                          form={filterConnectionFields(true)}
                          values={connection}
                          onChange={(field, value) =>
                            edit(aap.id, field, value)
                          }
                        />
                      </Flex>
                    </AccordionPanel>
                  </Accordion>
                </Flex>
              )}
              {step === 1 && discovery && (
                <Flex direction="column" gap="4">
                  <Text>
                    Choose which organizations the Portal will use for AAP
                    identity and job-template sync.
                  </Text>
                  <OrgChoices
                    discovery={discovery}
                    selection={selection}
                    onChange={ids => {
                      setReached(prior => Math.min(prior, 1));
                      setSelection(ids);
                    }}
                  />
                </Flex>
              )}
              {step === 2 && (
                <Flex direction="column" gap="3">
                  <Text>
                    Open a section to change its settings. You can skip optional
                    integrations.
                  </Text>
                  {additional.map(form => (
                    <Accordion
                      key={form.id}
                      defaultExpanded={form.id === 'ansible.aap-identity-sync'}
                    >
                      <AccordionTrigger title={form.title} />
                      <AccordionPanel>
                        {form.description && (
                          <p className="setup-note">{form.description}</p>
                        )}
                        <Fields
                          form={form}
                          values={values[form.id] ?? {}}
                          onChange={(field, value) =>
                            edit(form.id, field, value)
                          }
                        />
                      </AccordionPanel>
                    </Accordion>
                  ))}
                </Flex>
              )}
              {step === 3 && (
                <Flex direction="column" gap="3">
                  <Text>
                    The Portal restarts once to apply this setup. Then sign in
                    with AAP.
                  </Text>
                  <Card>
                    <CardBody>
                      <ReviewFields form={aap} values={connection} />
                      <Text>OAuth callback</Text>
                      <code>{catalog.callbackUrl}</code>
                    </CardBody>
                  </Card>
                  <Card>
                    <CardBody>
                      <h3>Organizations</h3>
                      <Text>
                        {discovery?.organizations
                          .filter(org => selection.includes(org.id))
                          .map(org => org.name)
                          .join(', ')}
                      </Text>
                    </CardBody>
                  </Card>
                  <Card>
                    <CardBody>
                      <h3>Plugin settings</h3>
                      <Flex direction="column" gap="3">
                        {changedForms.map(form => (
                          <Accordion key={form.id}>
                            <AccordionTrigger title={form.title} />
                            <AccordionPanel>
                              <ReviewFields
                                form={form}
                                values={values[form.id]}
                                showTitle={false}
                              />
                            </AccordionPanel>
                          </Accordion>
                        ))}
                        {changedForms.length === 0 && (
                          <Text>Use the current plugin configuration.</Text>
                        )}
                      </Flex>
                    </CardBody>
                  </Card>
                </Flex>
              )}
            </fieldset>
            <Flex gap="2" className="setup-actions">
              {step > 0 && (
                <Button
                  variant="secondary"
                  isDisabled={busy}
                  onPress={() => goTo(step - 1)}
                >
                  Back
                </Button>
              )}
              {step === 0 && (
                <Button
                  isDisabled={busy}
                  onPress={() => void run(checkConnection)}
                >
                  {busy ? 'Checking connection…' : 'Check connection'}
                </Button>
              )}
              {step === 1 && (
                <Button
                  isDisabled={
                    selection.length === 0 ||
                    selection.length > 100 ||
                    managedOrganizationCount(discovery?.policy ?? {}) >
                      selection.length
                  }
                  onPress={() => goTo(2)}
                >
                  Continue to plugin settings
                </Button>
              )}
              {step === 2 && (
                <Button
                  isDisabled={busy}
                  onPress={() =>
                    void run(async () => {
                      await request('/review', {
                        contributions: contributionValues(),
                      });
                      goTo(3);
                    })
                  }
                >
                  Review and apply
                </Button>
              )}
              {step === 3 && (
                <Button isDisabled={busy} onPress={() => void run(save)}>
                  Save and restart
                </Button>
              )}
            </Flex>
          </Flex>
        </CardBody>
      </Card>
      <form className="setup-end" method="post" action={`${base}/end`}>
        <Button type="submit" variant="tertiary" isDisabled={busy}>
          End setup session
        </Button>
      </form>
    </div>
  );
}

function Enrollment({ initial }: { initial: DOMStringMap }) {
  const [claimed, setClaimed] = useState(initial.claimed === 'true');
  const [catalog, setCatalog] = useState<Catalog>();
  const [token, setToken] = useState('');
  const [error, setError] = useState(initial.message ?? '');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!claimed || initial.pending === 'true') return () => {};
    const controller = new AbortController();
    request<Catalog>('/contributions', undefined, controller.signal)
      .then(setCatalog)
      .catch(problem => {
        if (!controller.signal.aborted) {
          setError(
            problem instanceof SetupError
              ? problem.message
              : 'Could not load plugin settings.',
          );
        }
      });
    return () => controller.abort();
  }, [claimed, initial.pending]);

  async function claim(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await request('/claim', { token });
      setToken('');
      setClaimed(true);
    } catch (problem) {
      setError(
        problem instanceof SetupError
          ? problem.message
          : 'Could not claim setup.',
      );
    } finally {
      setBusy(false);
    }
  }

  let content;
  if (initial.pending === 'true') {
    content = (
      <Pending
        revision={initial.revision ?? ''}
        appUrl={initial.appUrl ?? '/'}
      />
    );
  } else if (catalog) {
    content = <Wizard catalog={catalog} />;
  } else if (claimed) {
    content = !error && <Text role="status">Loading plugin settings…</Text>;
  } else {
    content = (
      <form onSubmit={claim}>
        <Flex direction="column" gap="3" align="start">
          <Text>Enter the enrollment token from the Portal launcher.</Text>
          <SecretField
            label="Enrollment token"
            required
            value={token}
            onChange={setToken}
          />
          <Button type="submit" isDisabled={busy}>
            Claim setup
          </Button>
        </Flex>
      </form>
    );
  }

  return (
    <>
      <header className="setup-header">
        <h1>Automation Portal</h1>
      </header>
      <main className="setup-shell">
        {catalog ? (
          content
        ) : (
          <Card className="setup-enrollment">
            <CardHeader>
              <h2>Portal setup</h2>
            </CardHeader>
            <CardBody>
              {error && <Alert status="danger">{error}</Alert>}
              {content}
            </CardBody>
          </Card>
        )}
      </main>
    </>
  );
}

const appearance = window.matchMedia('(prefers-color-scheme: dark)');
function syncTheme() {
  document.documentElement.dataset.themeMode = appearance.matches
    ? 'dark'
    : 'light';
}
appearance.addEventListener('change', syncTheme);
syncTheme();

const mount = document.getElementById('portal-setup');
if (mount) createRoot(mount).render(<Enrollment initial={mount.dataset} />);
