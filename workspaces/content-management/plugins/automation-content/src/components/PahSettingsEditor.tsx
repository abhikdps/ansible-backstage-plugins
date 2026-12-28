import { useState } from 'react';
import type { FormEvent } from 'react';
import {
  Alert,
  Button,
  Flex,
  NumberField,
  Text,
  TextField,
} from '@backstage/ui';
import { validPahSchedule } from '@ansible/automation-content-common/adminSettings';
import type { AdminSettingsEditorProps } from '@ansible/portal-extension-api/alpha';

type Repository = { name: string; frequency?: number; timeout?: number };

export function PahSettingsEditor({ state, save }: AdminSettingsEditorProps) {
  const repositories = (state.values.repositories ?? []) as Repository[];
  const [name, setName] = useState('');
  const [frequency, setFrequency] = useState<number>(NaN);
  const [timeout, setTimeout] = useState<number>(NaN);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const editable = state.canEdit && !state.fields.repositories.locked;
  const select = (repository: Repository) => {
    setName(repository.name);
    setFrequency(repository.frequency ?? NaN);
    setTimeout(repository.timeout ?? NaN);
  };
  async function submit(event: FormEvent) {
    event.preventDefault();
    const patch = { name, frequency, timeout };
    if (!validPahSchedule(patch)) {
      setMessage(
        'Enter a repository name and a timeout no greater than the sync interval.',
      );
      return;
    }
    setSaving(true);
    try {
      await save(patch);
      setMessage('');
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : 'Unable to save settings.',
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Flex direction="column" gap="4">
      {repositories.length > 0 && (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {repositories.map(repository => (
            <li key={repository.name}>
              <Flex gap="2" align="center">
                <Button
                  type="button"
                  variant="tertiary"
                  onPress={() => select(repository)}
                >
                  {repository.name}
                </Button>
                {repository.frequency && (
                  <Text>{repository.frequency} min interval</Text>
                )}
              </Flex>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={submit}>
        <fieldset
          disabled={!editable || saving}
          style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
        >
          <Flex direction="column" gap="3" align="start">
            <TextField
              label="Repository name"
              value={name}
              onChange={setName}
              isRequired
            />
            <NumberField
              label="Sync interval (minutes)"
              minValue={1}
              value={frequency}
              onChange={setFrequency}
              isRequired
            />
            <NumberField
              label="Timeout (minutes)"
              minValue={1}
              value={timeout}
              onChange={setTimeout}
              isRequired
            />
            <Button
              variant="primary"
              type="submit"
              isDisabled={!editable || saving}
            >
              Save repository schedule
            </Button>
          </Flex>
        </fieldset>
      </form>
      {message && <Alert status="danger" title={message} />}
    </Flex>
  );
}
