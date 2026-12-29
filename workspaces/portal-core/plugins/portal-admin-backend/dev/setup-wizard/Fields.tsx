// eslint-disable-next-line @backstage/no-undeclared-imports -- Bundled into the standalone browser asset at build time.
import { useRef } from 'react';
import {
  Button,
  Checkbox,
  Flex,
  NumberField,
  Text,
  TextField,
} from '@backstage/ui';
import type { SetupSettingsForm } from '@ansible/portal-extension-common';

type Values = Record<string, unknown>;

interface FieldsProps {
  form: SetupSettingsForm;
  values: Values;
  onChange: (field: string, value: unknown) => void;
}

function RepeatedFields({
  title,
  schema,
  rows,
  onChange,
  locked,
  limit,
}: {
  title: string;
  schema: SetupSettingsForm['schema'];
  rows: Values[];
  onChange: (rows: Values[]) => void;
  locked?: string;
  limit?: number;
}) {
  const next = useRef(rows.length);
  const keys = useRef(rows.map((_, index) => index));
  return (
    <fieldset>
      <legend>{title}</legend>
      <Flex direction="column" gap="3">
        {locked && <p className="setup-note">{locked}</p>}
        {rows.map((row, index) => (
          <fieldset
            key={keys.current[index] ?? index}
            disabled={Boolean(locked)}
          >
            <legend>
              {title} {index + 1}
            </legend>
            <Fields
              form={{
                id: '',
                title,
                category: '',
                schema,
                locked: {},
                values: {},
              }}
              values={row}
              onChange={(field, value) =>
                onChange(
                  rows.map((entry, position) =>
                    position === index ? { ...entry, [field]: value } : entry,
                  ),
                )
              }
            />
            {!locked && (
              <Button
                variant="tertiary"
                onPress={() => {
                  keys.current.splice(index, 1);
                  onChange(rows.filter((_, position) => position !== index));
                }}
              >
                Remove entry {index + 1}
              </Button>
            )}
          </fieldset>
        ))}
        {!locked && rows.length < (limit ?? 30) && (
          <Button
            variant="secondary"
            onPress={() => {
              keys.current.push(next.current++);
              onChange([...rows, {}]);
            }}
          >
            Add {title === 'Repositories' ? 'repository' : 'entry'}
          </Button>
        )}
      </Flex>
    </fieldset>
  );
}

export function Fields({ form, values, onChange }: FieldsProps) {
  return (
    <Flex direction="column" gap="3">
      {Object.entries(form.schema.properties).map(([name, field]) => {
        const value = values[name] ?? form.values[name];
        const locked = form.locked[name];
        const required = form.schema.required?.includes(name);
        const secret = form.secretFields?.includes(name);
        if (field.type === 'array') {
          return (
            <RepeatedFields
              key={name}
              title={field.title}
              schema={field.items}
              rows={Array.isArray(value) ? value : []}
              locked={locked}
              limit={field.maxItems}
              onChange={rows => onChange(name, rows)}
            />
          );
        }
        if (locked) {
          let display = locked;
          if (!secret && typeof value === 'boolean') {
            display = `${value ? 'On' : 'Off'} · ${locked}`;
          } else if (
            !secret &&
            (typeof value === 'string' || typeof value === 'number')
          ) {
            display = `${value} · ${locked}`;
          }
          return (
            <div key={name}>
              <strong>{field.title}</strong>
              <div>{display}</div>
            </div>
          );
        }
        if (field.type === 'boolean') {
          return (
            <Checkbox
              key={name}
              isSelected={value === true}
              onChange={next => onChange(name, next)}
            >
              {field.title}
            </Checkbox>
          );
        }
        if (field.type === 'integer') {
          return (
            <NumberField
              key={name}
              label={field.title}
              minValue={field.minimum}
              maxValue={field.maximum}
              isRequired={required}
              value={typeof value === 'number' ? value : NaN}
              onChange={next =>
                onChange(name, Number.isFinite(next) ? next : undefined)
              }
            />
          );
        }
        if (secret) {
          return (
            <SecretField
              key={name}
              label={field.title}
              required={required}
              value={typeof value === 'string' ? value : ''}
              onChange={next => onChange(name, next)}
            />
          );
        }
        return (
          <TextField
            key={name}
            label={field.title}
            type={field.format === 'uri' ? 'url' : 'text'}
            isRequired={required}
            value={typeof value === 'string' ? value : ''}
            onChange={next => onChange(name, next)}
          />
        );
      })}
    </Flex>
  );
}

export function ReviewFields({ form, values }: Omit<FieldsProps, 'onChange'>) {
  const submitted = Object.keys(values).length > 0;
  return (
    <section>
      <h3>{form.title}</h3>
      {!submitted && <Text>Use the current configuration.</Text>}
      {submitted && (
        <dl className="setup-review">
          {Object.entries(form.schema.properties).flatMap(([name, field]) => {
            const value = values[name] ?? form.values[name];
            if (value === undefined) return [];
            let summary: string;
            if (form.secretFields?.includes(name)) {
              summary = 'Provided';
            } else if (Array.isArray(value) && field.type === 'array') {
              summary = value.length
                ? value
                    .map((row: Values) => {
                      const details = Object.entries(field.items.properties)
                        .filter(
                          ([key]) =>
                            typeof row[key] === 'number' ||
                            typeof row[key] === 'string',
                        )
                        .map(([key, item]) => `${item.title}: ${row[key]}`);
                      return details.join(', ');
                    })
                    .join(' · ')
                : 'None';
            } else if (typeof value === 'boolean') {
              summary = value ? 'On' : 'Off';
            } else {
              summary = String(value);
            }
            return [
              <dt key={`${name}-label`}>{field.title}</dt>,
              <dd key={name}>
                {summary}
                {form.locked[name] && ` · ${form.locked[name]}`}
              </dd>,
            ];
          })}
        </dl>
      )}
    </section>
  );
}

export function SecretField({
  label,
  value,
  required,
  onChange,
}: {
  label: string;
  value: string;
  required?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="setup-secret">
      {label}
      <input
        type="password"
        autoComplete="off"
        required={required}
        value={value}
        onChange={event => onChange(event.target.value)}
      />
    </label>
  );
}
