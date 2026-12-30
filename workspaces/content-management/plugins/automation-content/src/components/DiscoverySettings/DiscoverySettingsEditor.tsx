import { useState, type FormEvent } from 'react';
import { Alert, Button, Flex, Text } from '@backstage/ui';
import type { AdminSettingsEditorProps } from '@ansible/portal-extension-api/alpha';
import {
  gitDiscoverySetupSettings,
  ociDiscoverySetupSettings,
} from '@ansible/automation-content-common/setupSettings';
import { DiscoveryField, type RowDetails } from './DiscoveryFields';
import styles from './discoverySettings.module.css';

interface DiscoveryEditorProps extends AdminSettingsEditorProps {
  schema: typeof gitDiscoverySetupSettings.schema;
  choiceField?: string;
  rowDetails?: RowDetails;
  warning?(patch: Record<string, unknown>): string | undefined;
}

export function DiscoverySettingsEditor({
  state,
  save,
  schema,
  choiceField,
  rowDetails,
  warning,
}: DiscoveryEditorProps) {
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [reset, setReset] = useState(0);
  const [failure, setFailure] = useState<string>();
  const [saving, setSaving] = useState(false);
  const patch = Object.fromEntries(
    Object.entries(draft).filter(
      ([name, value]) =>
        !state.fields[name]?.locked &&
        JSON.stringify(value) !== JSON.stringify(state.values[name]),
    ),
  );
  const hasChanges = Object.keys(patch).length > 0;
  const caution = warning?.(patch);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!hasChanges || saving || !state.canEdit) return;
    setFailure(undefined);
    setSaving(true);
    try {
      await save(patch);
    } catch (error) {
      setFailure(
        error instanceof Error
          ? error.message
          : 'Unable to save discovery settings.',
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className={styles.form}>
      <Flex direction="column" gap="3" key={reset}>
        {Object.entries(schema.properties).map(([name, field]) => {
          const metadata = state.fields[name];
          return (
            <div key={name}>
              <DiscoveryField
                field={field}
                value={
                  Object.hasOwn(draft, name) ? draft[name] : state.values[name]
                }
                disabled={saving || !state.canEdit || Boolean(metadata?.locked)}
                choiceField={choiceField}
                rowDetails={rowDetails}
                options={metadata?.options}
                onChange={value =>
                  setDraft(previous => ({ ...previous, [name]: value ?? null }))
                }
              />
              {metadata?.reason && <Text>{metadata.reason}</Text>}
            </div>
          );
        })}
        {caution && <Alert status="warning" title={caution} />}
        {failure && <Alert status="danger" title={failure} />}
        <Flex gap="2">
          <Button
            type="submit"
            isDisabled={!state.canEdit || saving || !hasChanges}
          >
            Save
          </Button>
          <Button
            type="button"
            variant="secondary"
            isDisabled={saving || !hasChanges}
            onPress={() => {
              setDraft({});
              setFailure(undefined);
              setReset(previous => previous + 1);
            }}
          >
            Reset to saved
          </Button>
        </Flex>
      </Flex>
    </form>
  );
}

export function GitDiscoverySettingsEditor(props: AdminSettingsEditorProps) {
  return (
    <DiscoverySettingsEditor
      key={props.state.revision}
      {...props}
      schema={gitDiscoverySetupSettings.schema}
      choiceField="connection"
    />
  );
}

export function OciDiscoverySettingsEditor(props: AdminSettingsEditorProps) {
  return (
    <DiscoverySettingsEditor
      key={props.state.revision}
      {...props}
      schema={ociDiscoverySetupSettings.schema}
      choiceField="registry"
    />
  );
}
