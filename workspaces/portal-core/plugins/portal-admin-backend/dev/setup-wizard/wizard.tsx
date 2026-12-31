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
import type {
  AdminSettingsRestart,
  SetupActionResult,
  SetupSettingsForm,
} from '@ansible/portal-extension-common';
import { Fields, ReviewFields, SecretField } from './Fields';
import './wizard.css';

type Values = Record<string, unknown>;
type Catalog = {
  sections: SetupSettingsForm[];
  appUrl: string;
  localDev: boolean;
  deploymentRollout?: boolean;
};
const base = '/api/portal-admin/setup';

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

function Pending({
  revision,
  appUrl,
  localDev,
  deploymentRollout,
}: {
  revision: string;
  appUrl: string;
  localDev: boolean;
  deploymentRollout?: boolean;
}) {
  const restartTarget = deploymentRollout
    ? 'Portal deployment'
    : 'local Portal';
  const [status, setStatus] = useState(
    deploymentRollout || localDev
      ? `Waiting for the ${restartTarget} to restart…`
      : 'Settings saved. Restart the backend to load the revision.',
  );
  const [ready, setReady] = useState(false);
  const [retrySetup, setRetrySetup] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const deadline = Date.now() + 240_000;
    let retry: ReturnType<typeof setTimeout>;
    async function check() {
      const current = await request<{
        revision?: string;
        state: string;
        restart?: AdminSettingsRestart;
      }>('/status', undefined, controller.signal).catch(() => undefined);
      if (controller.signal.aborted) return;
      if (
        current?.state === 'running' &&
        (!revision || current.revision === revision)
      ) {
        setStatus('The saved configuration is running.');
        setReady(true);
      } else if (
        current?.state === 'setup' &&
        current.restart?.revision === revision &&
        current.restart.state === 'rolled-back'
      ) {
        setStatus(
          'The rollout failed and the Portal restored enrollment. Use a new enrollment token to try again.',
        );
        setRetrySetup(true);
      } else if (Date.now() >= deadline) {
        setStatus(
          deploymentRollout
            ? 'The Portal did not report the saved configuration. Ask the deployment operator to check the rollout.'
            : 'The Portal did not report the saved configuration. Check the terminal for startup or recovery details.',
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
  }, [deploymentRollout, revision]);
  return (
    <Flex direction="column" gap="3">
      <Text role="status">{status}</Text>
      {ready && <Link href={appUrl}>Open portal sign-in</Link>}
      {retrySetup && <Link href={base}>Return to enrollment</Link>}
    </Flex>
  );
}

function Choices({
  form,
  choices,
  selected,
  onChange,
}: {
  form: NonNullable<SetupSettingsForm['selection']>;
  choices: SetupActionResult;
  selected: string[];
  onChange: (values: string[]) => void;
}) {
  const { options, single, locked, requiredCount, maxItems } = choices;
  return (
    <fieldset className="setup-choices">
      <legend>{single ? 'Choose one' : form.label}</legend>
      {locked && (
        <Alert status="info">
          Selection is managed by deployment configuration.
        </Alert>
      )}
      {!options.length && <Alert status="warning">{form.emptyMessage}</Alert>}
      {options.length > 0 && (requiredCount ?? 0) > selected.length && (
        <Alert status="warning">{form.unavailableMessage}</Alert>
      )}
      <div className="setup-choice-list">
        {options.map(({ value, label }) => (
          <label key={value} className="setup-choice">
            <input
              type={single ? 'radio' : 'checkbox'}
              name="setup-selection"
              checked={selected.includes(value)}
              disabled={locked}
              onChange={event => {
                if (single) onChange([value]);
                else if (event.currentTarget.checked)
                  onChange([...selected, value]);
                else onChange(selected.filter(item => item !== value));
              }}
            />
            <span>{label}</span>
          </label>
        ))}
      </div>
      <Text role="status">{selected.length} selected</Text>
      {maxItems !== undefined && selected.length > maxItems && (
        <Alert status="warning">Select at most {maxItems} options.</Alert>
      )}
    </fieldset>
  );
}

function SectionFields({
  form,
  values,
  onChange,
}: {
  form: SetupSettingsForm;
  values: Values;
  onChange: (field: string, value: unknown) => void;
}) {
  const details = form.details;
  function fields(insideDetails: boolean) {
    const properties = Object.fromEntries(
      Object.entries(form.schema.properties).filter(
        ([key]) => Boolean(details?.fields.includes(key)) === insideDetails,
      ),
    );
    return (
      <Fields
        form={{ ...form, schema: { ...form.schema, properties } }}
        values={values}
        onChange={onChange}
      />
    );
  }
  return (
    <Flex direction="column" gap="4">
      {form.description && <Text>{form.description}</Text>}
      {fields(false)}
      {details && (
        <Accordion>
          <AccordionTrigger title={details.title} />
          <AccordionPanel>
            <Flex direction="column" gap="3">
              {details.note && <Text>{details.note}</Text>}
              {details.value && <code>{details.value}</code>}
              {fields(true)}
            </Flex>
          </AccordionPanel>
        </Accordion>
      )}
    </Flex>
  );
}

function Wizard({ catalog }: { catalog: Catalog }) {
  const [step, setStep] = useState(0);
  const [reached, setReached] = useState(0);
  const [values, setValues] = useState<Record<string, Values>>({});
  const [choices, setChoices] = useState<Record<string, SetupActionResult>>({});
  const [revision, setRevision] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const requestRunning = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const guided = catalog.sections.filter(form => form.step);
  const additional = catalog.sections.filter(form => !form.step);
  const steps = [
    ...guided.map(form => ({
      title: form.step!.navigationLabel,
      heading: form.title,
    })),
    { title: 'Plugin settings', heading: 'Configure plugin settings' },
    { title: 'Review and apply', heading: 'Review your setup' },
  ];
  const current = guided[step];
  const onReview = step === steps.length - 1;
  const currentChoices = current && choices[current.id];
  const selected =
    (current && (values[current.id]?.selected as string[] | undefined)) ?? [];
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

  function edit(form: SetupSettingsForm, field: string, value: unknown) {
    const target = form.action?.provides;
    if (target)
      setChoices(prior => {
        const updated = { ...prior };
        delete updated[target];
        return updated;
      });
    setReached(prior => Math.min(prior, step));
    setValues(prior => {
      const updated = {
        ...prior,
        [form.id]: { ...prior[form.id], [field]: value },
      };
      if (target) delete updated[target];
      return updated;
    });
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

  async function check(form: SetupSettingsForm) {
    const target = form.action!.provides;
    const result = await request<SetupActionResult>(
      `/actions/${encodeURIComponent(form.id)}`,
      {
        draft: { [form.id]: values[form.id] ?? {} },
      },
    );
    setChoices(prior => ({ ...prior, [target]: result }));
    setValues(prior => {
      const previous = (prior[target]?.selected as string[] | undefined) ?? [];
      const selection = result.locked
        ? result.selected
        : previous.filter(id =>
            result.options.some(option => option.value === id),
          );
      return { ...prior, [target]: { selected: selection } };
    });
    goTo(step + 1);
  }

  async function save() {
    let result;
    try {
      result = await request<{ revision: string }>('/apply', {
        draft: values,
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
    return (
      <Pending
        revision={revision}
        appUrl={catalog.appUrl}
        localDev={catalog.localDev}
        deploymentRollout={catalog.deploymentRollout}
      />
    );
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
              {current &&
                (current.selection ? (
                  <Flex direction="column" gap="4">
                    {current.description && <Text>{current.description}</Text>}
                    {currentChoices && (
                      <Choices
                        form={current.selection}
                        choices={currentChoices}
                        selected={selected}
                        onChange={next => edit(current, 'selected', next)}
                      />
                    )}
                  </Flex>
                ) : (
                  <SectionFields
                    form={current}
                    values={values[current.id] ?? {}}
                    onChange={(field, value) => edit(current, field, value)}
                  />
                ))}
              {step === guided.length && (
                <Flex direction="column" gap="3">
                  <Text>
                    Open a section to change its settings. You can skip optional
                    integrations.
                  </Text>
                  {additional.map(form => (
                    <Accordion
                      key={form.id}
                      defaultExpanded={form.defaultExpanded}
                    >
                      <AccordionTrigger title={form.title} />
                      <AccordionPanel>
                        <SectionFields
                          form={form}
                          values={values[form.id] ?? {}}
                          onChange={(field, value) => edit(form, field, value)}
                        />
                      </AccordionPanel>
                    </Accordion>
                  ))}
                </Flex>
              )}
              {onReview && (
                <Flex direction="column" gap="3">
                  <Text>
                    {catalog.localDev
                      ? 'The Portal restarts once to apply this setup. Then continue to sign-in.'
                      : 'Restart the backend to apply this setup, then continue to sign-in.'}
                  </Text>
                  {guided.map(form => (
                    <Card key={form.id}>
                      <CardBody>
                        {form.selection ? (
                          <>
                            <h3>{form.step?.navigationLabel}</h3>
                            <Text>
                              {choices[form.id]?.options
                                .filter(option =>
                                  (
                                    values[form.id]?.selected as
                                      | string[]
                                      | undefined
                                  )?.includes(option.value),
                                )
                                .map(option => option.label)
                                .join(', ')}
                            </Text>
                          </>
                        ) : (
                          <ReviewFields
                            form={form}
                            values={values[form.id] ?? {}}
                          />
                        )}
                        {form.details?.value && (
                          <code>{form.details.value}</code>
                        )}
                      </CardBody>
                    </Card>
                  ))}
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
              {current?.action && (
                <Button
                  isDisabled={busy}
                  onPress={() => void run(() => check(current))}
                >
                  {current.action.label}
                </Button>
              )}
              {current && !current.action && (
                <Button
                  isDisabled={
                    busy ||
                    Boolean(
                      current.selection &&
                        (!currentChoices ||
                          !selected.length ||
                          selected.length <
                            (currentChoices.requiredCount ?? 0) ||
                          selected.length >
                            (currentChoices.maxItems ?? Infinity)),
                    )
                  }
                  onPress={() => goTo(step + 1)}
                >
                  {step + 1 === guided.length
                    ? 'Continue to plugin settings'
                    : 'Continue'}
                </Button>
              )}
              {step === guided.length && (
                <Button
                  isDisabled={busy}
                  onPress={() =>
                    void run(async () => {
                      await request('/review', { draft: values });
                      goTo(step + 1);
                    })
                  }
                >
                  Review and apply
                </Button>
              )}
              {onReview && (
                <Button isDisabled={busy} onPress={() => void run(save)}>
                  {catalog.localDev || catalog.deploymentRollout
                    ? 'Save and restart'
                    : 'Save settings for restart'}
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
        localDev={initial.localDev === 'true'}
        deploymentRollout={initial.deploymentRollout === 'true'}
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
