// eslint-disable-next-line @backstage/no-undeclared-imports -- Bundled into the standalone browser asset at build time.
import { useEffect, useRef, useState, type FormEvent } from 'react';
// eslint-disable-next-line @backstage/no-undeclared-imports -- Bundled into the standalone browser asset at build time.
import { createRoot } from 'react-dom/client';
import {
  Alert,
  Button,
  Card,
  CardBody,
  CardHeader,
  Checkbox,
  Flex,
  Link,
  Radio,
  RadioGroup,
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
  if (policy.multiOrgEnabled === false) {
    return (
      <RadioGroup
        aria-label="AAP organizations"
        isDisabled={Boolean(policy.lockedOrgs)}
        value={String(selection[0] ?? '')}
        onChange={value => onChange([Number(value)])}
      >
        {organizations.map(({ id, name }) => (
          <Radio key={id} value={String(id)}>
            {name}
          </Radio>
        ))}
      </RadioGroup>
    );
  }
  return (
    <Flex direction="column" gap="2">
      {organizations.map(({ id, name }) => (
        <Checkbox
          key={id}
          isDisabled={Boolean(policy.lockedOrgs)}
          isSelected={selection.includes(id)}
          onChange={selected =>
            onChange(
              selected
                ? [...selection, id]
                : selection.filter(value => value !== id),
            )
          }
        >
          {name}
        </Checkbox>
      ))}
    </Flex>
  );
}

const steps = [
  'Connect to AAP',
  'Confirm the portal URL',
  'Select AAP organizations',
  'Configure plugin settings',
  'Apply and test',
];

function Wizard({ catalog }: { catalog: Catalog }) {
  const [step, setStep] = useState(0);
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
  const connection = values[aap.id] ?? {};

  useEffect(() => {
    heading.current?.focus();
  }, [step]);

  function edit(section: string, field: string, value: unknown) {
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
        .filter(org => selected?.includes(org.name.toLowerCase()))
        .map(org => org.id),
    );
    setStep(1);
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
    <Flex direction="column" gap="4">
      <Text>
        Step {step + 1} of {steps.length}
      </Text>
      <h2 ref={heading} tabIndex={-1}>
        {steps[step]}
      </h2>
      {error && <Alert status="danger">{error}</Alert>}
      <fieldset
        disabled={busy}
        className="setup-fields"
        aria-label={steps[step]}
      >
        {step === 0 && (
          <Fields
            form={aap}
            values={connection}
            onChange={(field, value) => edit(aap.id, field, value)}
          />
        )}
        {step === 1 && (
          <>
            <p>
              Portal URL <code>{catalog.appUrl}</code>
            </p>
            <p>Register this callback in the AAP OAuth application.</p>
            <p>
              <code>{catalog.callbackUrl}</code>
            </p>
          </>
        )}
        {step === 2 && discovery && (
          <OrgChoices
            discovery={discovery}
            selection={selection}
            onChange={setSelection}
          />
        )}
        {step === 3 && (
          <Flex direction="column" gap="4">
            {additional.length === 0 && (
              <Text>No additional plugin settings are enabled.</Text>
            )}
            {additional.map(form => (
              <Card key={form.id}>
                <CardHeader>
                  <h3>{form.title}</h3>
                </CardHeader>
                <CardBody>
                  <Fields
                    form={form}
                    values={values[form.id] ?? {}}
                    onChange={(field, value) => edit(form.id, field, value)}
                  />
                </CardBody>
              </Card>
            ))}
          </Flex>
        )}
        {step === 4 && (
          <Flex direction="column" gap="2">
            <ReviewFields form={aap} values={connection} />
            <Text>
              Organizations{' '}
              {discovery?.organizations
                .filter(org => selection.includes(org.id))
                .map(org => org.name)
                .join(', ')}
            </Text>
            {additional.map(form => (
              <ReviewFields
                key={form.id}
                form={form}
                values={values[form.id] ?? {}}
              />
            ))}
            <Text>
              The local Portal will restart after saving the configuration.
            </Text>
          </Flex>
        )}
      </fieldset>
      <Flex gap="2" className="setup-actions">
        {step > 0 && (
          <Button
            variant="secondary"
            isDisabled={busy}
            onPress={() => {
              setError('');
              setStep(step - 1);
            }}
          >
            Back
          </Button>
        )}
        {step === 0 && (
          <Button isDisabled={busy} onPress={() => void run(checkConnection)}>
            Check connection
          </Button>
        )}
        {step === 1 && <Button onPress={() => setStep(2)}>Confirm URL</Button>}
        {step === 2 && (
          <Button
            isDisabled={selection.length === 0}
            onPress={() => setStep(3)}
          >
            Continue to plugin settings
          </Button>
        )}
        {step === 3 && (
          <Button
            isDisabled={busy}
            onPress={() =>
              void run(async () => {
                await request('/review', {
                  contributions: contributionValues(),
                });
                setStep(4);
              })
            }
          >
            Review
          </Button>
        )}
        {step === 4 && (
          <Button isDisabled={busy} onPress={() => void run(save)}>
            Save and restart
          </Button>
        )}
      </Flex>
      <form method="post" action={`${base}/end`}>
        <Button type="submit" variant="tertiary" isDisabled={busy}>
          End setup session
        </Button>
      </form>
    </Flex>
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
    <main className="setup-shell">
      <h1>Portal setup</h1>
      {error && <Alert status="danger">{error}</Alert>}
      {content}
    </main>
  );
}

const mount = document.getElementById('portal-setup');
if (mount) createRoot(mount).render(<Enrollment initial={mount.dataset} />);
