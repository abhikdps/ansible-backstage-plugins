import { useState } from 'react';
import type { FormEvent } from 'react';
import Button from '@mui/material/Button';
import TextField from '@mui/material/TextField';
import { validPahSchedule } from '@ansible/automation-content-common/adminSettings';
import type { AdminSettingsEditorProps } from '@ansible/portal-extension-api/alpha';

type Repository = { name: string; frequency?: number; timeout?: number };

export function PahSettingsEditor({ state, save }: AdminSettingsEditorProps) {
  const repositories = (state.values.repositories ?? []) as Repository[];
  const [name, setName] = useState('');
  const [frequency, setFrequency] = useState('');
  const [timeout, setTimeout] = useState('');
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const editable = state.canEdit && !state.fields.repositories.locked;
  const select = (repository: Repository) => {
    setName(repository.name);
    setFrequency(String(repository.frequency ?? ''));
    setTimeout(String(repository.timeout ?? ''));
  };
  async function submit(event: FormEvent) {
    event.preventDefault();
    const patch = {
      name,
      frequency: Number(frequency),
      timeout: Number(timeout),
    };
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
    <>
      {repositories.length > 0 && (
        <ul>
          {repositories.map(repository => (
            <li key={repository.name}>
              <Button type="button" onClick={() => select(repository)}>
                {repository.name}
              </Button>
              {repository.frequency && (
                <span>{repository.frequency} min interval</span>
              )}
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={submit}>
        <fieldset disabled={!editable || saving}>
          <TextField
            label="Repository name"
            value={name}
            onChange={event => setName(event.target.value)}
            required
          />
          <TextField
            label="Sync interval (minutes)"
            inputProps={{ min: 1 }}
            type="number"
            value={frequency}
            onChange={event => setFrequency(event.target.value)}
            required
          />
          <TextField
            label="Timeout (minutes)"
            inputProps={{ min: 1 }}
            type="number"
            value={timeout}
            onChange={event => setTimeout(event.target.value)}
            required
          />
          <Button type="submit" disabled={!editable || saving}>
            Save repository schedule
          </Button>
        </fieldset>
      </form>
      {message && <p role="alert">{message}</p>}
    </>
  );
}
