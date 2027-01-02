import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { Fetcher } from '../../lib/api/serviceDeliverables';
import { readBody, useRead, type Read } from '../shared/states/useRead';
import { FieldReadFailed, categoryChoices } from '../tickets/ticketDraft';
import { assignableUsers } from '../tickets/ticketWorkbenchTypes';

type Row = { id: string; name?: string | null; email?: string; status?: string; parentId?: string | null; isActive?: boolean };

/** A person or a category. `usable: false` can stay, but is not offered anew. */
interface Choice {
  id: string;
  name: string;
  usable: boolean;
}

interface FieldProps {
  fetcher: Fetcher;
  orgId: string;
  /** '' = none. */
  value: string;
  /** What is saved: it stays selectable when the list does not hold it. */
  saved: string;
  onChange: (id: string) => void;
  className: string;
  labelClassName: string;
}

function useChoices(path: string, fetcher: Fetcher, orgId: string, toChoices: (rows: Row[]) => Choice[]): Read<Choice[]> {
  return useRead(`${orgId}:${path}`, async (_key, signal) => {
    const body = await readBody<{ data?: unknown } | Row[]>(await fetcher(path, { signal }));
    const rows = Array.isArray(body) ? body : body.data;
    // Anything else would read as "there is nobody".
    if (!Array.isArray(rows)) throw new Error(`${path}: the answer holds no list`);
    return toChoices((rows as Row[]).filter((row) => typeof row.id === 'string'));
  }, { keepOnFailure: (choices) => choices.length > 0 });
}

function ChoiceField({ read, value, saved, onChange, label, none, help, failed, unusable, testId, className, labelClassName }:
  Omit<FieldProps, 'fetcher' | 'orgId'> & { read: Read<Choice[]>; label: string; none: string; help: string; failed: string; unusable: (name: string) => string; testId: string }) {
  const { t } = useTranslation('deliverables');
  const id = useId();
  const choices = read.data;
  const offered = choices?.filter((choice) => choice.usable || choice.id === saved) ?? [];
  const unlisted = value !== '' && !offered.some((choice) => choice.id === value);
  return (
    <div>
      <label htmlFor={id} className={labelClassName}>{label}</label>
      <select
        id={id}
        className={className}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={choices === null}
        aria-describedby={`${id}-help`}
        data-testid={testId}
      >
        <option value="">{read.loading && choices === null && !value ? t('form.choicesLoading') : none}</option>
        {offered.map((choice) => (
          <option key={choice.id} value={choice.id}>
            {choice.usable ? choice.name : unusable(choice.name)}
          </option>
        ))}
        {unlisted && (
          <option value={value}>{read.loading && choices === null ? t('form.choicesLoading') : t('form.choiceUnlisted')}</option>
        )}
      </select>
      <p id={`${id}-help`} className="mt-1 text-xs text-muted-foreground">{help}</p>
      {read.error && <FieldReadFailed error={read.error} message={failed} onRetry={read.reload} testId={`${testId}-error`} />}
    </div>
  );
}

const people = (rows: Row[]): Choice[] => {
  const assignable = new Set(assignableUsers(rows));
  return rows.map((row) => ({ id: row.id, name: row.name?.trim() || row.email || row.id, usable: assignable.has(row) }));
};

const categories = (rows: Row[]): Choice[] => {
  const named = rows.map((row) => ({ id: row.id, name: row.name ?? row.id, parentId: row.parentId ?? null, isActive: row.isActive !== false }));
  return [
    ...categoryChoices(named.filter((row) => row.isActive)).map(({ id, label }) => ({ id, name: label, usable: true })),
    ...named.filter((row) => !row.isActive).map(({ id, name }) => ({ id, name, usable: false })),
  ];
};

/** Who gets the ticket of each occurrence. The server takes a user of the partner, and `/users` lists those. */
export function OwnerField({ fetcher, orgId, ...field }: FieldProps) {
  const { t } = useTranslation('deliverables');
  const read = useChoices('/users', fetcher, orgId, people);
  return (
    <ChoiceField
      {...field}
      read={read}
      label={t('form.owner')}
      none={t('form.ownerNone')}
      help={t('form.ownerHelp')}
      failed={t('form.ownersFailed')}
      unusable={(name) => t('form.ownerUnusable', { name })}
      testId="deliverable-form-owner"
    />
  );
}

/** The category of the ticket of each occurrence, from the partner's list. */
export function TicketCategoryField({ fetcher, orgId, ...field }: FieldProps) {
  const { t } = useTranslation('deliverables');
  const read = useChoices('/ticket-categories', fetcher, orgId, categories);
  return (
    <ChoiceField
      {...field}
      read={read}
      label={t('form.ticketCategory')}
      none={t('form.ticketCategoryNone')}
      help={t('form.ticketCategoryHelp')}
      failed={t('form.ticketCategoriesFailed')}
      unusable={(name) => t('form.choiceInactive', { name })}
      testId="deliverable-form-ticket-category"
    />
  );
}
