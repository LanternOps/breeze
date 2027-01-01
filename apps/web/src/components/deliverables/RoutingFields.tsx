import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { Fetcher } from '../../lib/api/serviceDeliverables';
import { readBody, useRead, type Read } from '../shared/states/useRead';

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

function useChoices(path: string, fetcher: Fetcher, orgId: string, toChoice: (row: Record<string, unknown>) => Choice): Read<Choice[]> {
  return useRead(`${orgId}:${path}`, async (_key, signal) => {
    const body = await readBody<{ data?: unknown } | unknown[]>(await fetcher(path, { signal }));
    const rows = Array.isArray(body) ? body : body.data;
    // Anything else would read as "there is nobody".
    if (!Array.isArray(rows)) throw new Error(`${path}: the answer holds no list`);
    return (rows as Record<string, unknown>[])
      .filter((row) => typeof row.id === 'string')
      .map(toChoice);
  }, { keepOnFailure: (choices) => choices.length > 0 });
}

function ChoiceField({ read, value, saved, onChange, label, none, help, failed, forbidden, testId, className, labelClassName }:
  Omit<FieldProps, 'fetcher' | 'orgId'> & { read: Read<Choice[]>; label: string; none: string; help: string; failed: string; forbidden: string; testId: string }) {
  const { t } = useTranslation('deliverables');
  const id = useId();
  const choices = read.data;
  const offered = choices?.filter((choice) => choice.usable || choice.id === saved) ?? [];
  const unlisted = value !== '' && !offered.some((choice) => choice.id === value);
  const describedBy = [`${id}-help`, read.error ? `${id}-error` : ''].filter(Boolean).join(' ');
  return (
    <div>
      <label htmlFor={id} className={labelClassName}>{label}</label>
      <select
        id={id}
        className={className}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={choices === null}
        aria-describedby={describedBy}
        data-testid={testId}
      >
        <option value="">{read.loading && choices === null && !value ? t('form.choicesLoading') : none}</option>
        {offered.map((choice) => (
          <option key={choice.id} value={choice.id}>
            {choice.usable ? choice.name : t('form.choiceInactive', { name: choice.name })}
          </option>
        ))}
        {unlisted && (
          <option value={value}>{read.loading && choices === null ? t('form.choicesLoading') : t('form.choiceUnlisted')}</option>
        )}
      </select>
      <p id={`${id}-help`} className="mt-1 text-xs text-muted-foreground">{help}</p>
      {read.error && (
        <p id={`${id}-error`} className="mt-1 text-xs text-muted-foreground" data-testid={`${testId}-error`}>
          {read.error.kind === 'forbidden' ? forbidden : failed}
          {read.error.kind !== 'forbidden' && (
            <>
              {' '}
              <button type="button" onClick={read.reload} className="underline hover:text-foreground" data-testid={`${testId}-retry`}>
                {t('actions.retry')}
              </button>
            </>
          )}
        </p>
      )}
    </div>
  );
}

const nameOf = (row: Record<string, unknown>): string =>
  (typeof row.name === 'string' && row.name.trim()) || (typeof row.email === 'string' && row.email) || String(row.id);

/** Who gets the ticket of each occurrence. The server takes a user of the partner, and `/users` lists those. */
export function OwnerField({ fetcher, orgId, ...field }: FieldProps) {
  const { t } = useTranslation('deliverables');
  const read = useChoices('/users', fetcher, orgId, (row) => ({ id: String(row.id), name: nameOf(row), usable: row.status !== 'disabled' }));
  return (
    <ChoiceField
      {...field}
      read={read}
      label={t('form.owner')}
      none={t('form.ownerNone')}
      help={t('form.ownerHelp')}
      failed={t('form.ownersFailed')}
      forbidden={t('form.ownersForbidden')}
      testId="deliverable-form-owner"
    />
  );
}

/** The category of the ticket of each occurrence, from the partner's list. */
export function TicketCategoryField({ fetcher, orgId, ...field }: FieldProps) {
  const { t } = useTranslation('deliverables');
  const read = useChoices('/ticket-categories', fetcher, orgId, (row) => ({ id: String(row.id), name: nameOf(row), usable: row.isActive !== false }));
  return (
    <ChoiceField
      {...field}
      read={read}
      label={t('form.ticketCategory')}
      none={t('form.ticketCategoryNone')}
      help={t('form.ticketCategoryHelp')}
      failed={t('form.ticketCategoriesFailed')}
      forbidden={t('form.ticketCategoriesForbidden')}
      testId="deliverable-form-ticket-category"
    />
  );
}
