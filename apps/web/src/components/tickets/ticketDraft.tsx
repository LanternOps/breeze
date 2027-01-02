// What every form that creates a ticket shares: the fields, their limits, the
// category choices, and how a request says what was filled in. What a form fills
// in by itself, and its other fields, stay with the form.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import type { RecordFetch } from '@/hooks/useRecordOrg';
import { fetchWithAuth } from '../../stores/auth';
import ReadFailed from '../shared/ReadFailed';
import { loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { readBody } from '../shared/states/useRead';
import type { TicketPriority } from './ticketConfig';

const SUBJECT_MAX = 255;
const PRIORITIES: readonly TicketPriority[] = ['low', 'normal', 'high', 'urgent'];

export interface TicketDraft {
  subject: string;
  description: string;
  /** Undefined: not chosen, so the server's rules set it. */
  priority: TicketPriority | undefined;
  /** '' = none. */
  categoryId: string;
}

/** The fields of a create request: text trimmed, what was not filled in left out. */
export function ticketDraftBody({ subject, description, priority, categoryId }: TicketDraft): Partial<TicketDraft> {
  return {
    ...(subject.trim() ? { subject: subject.trim() } : {}),
    ...(description.trim() ? { description: description.trim() } : {}),
    ...(priority ? { priority } : {}),
    ...(categoryId ? { categoryId } : {}),
  };
}

export interface TicketCategory { id: string; name: string; parentId: string | null }

export interface TicketCategories {
  categories: TicketCategory[];
  error: LoadError | null;
  reload: () => Promise<void>;
}

/** The active categories. The field is optional: a failure is said there and never blocks a form. */
export function useTicketCategories(send: RecordFetch = fetchWithAuth): TicketCategories {
  const [categories, setCategories] = useState<TicketCategory[]>([]);
  const [error, setError] = useState<LoadError | null>(null);
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const body = await readBody<{ data?: Array<TicketCategory & { isActive: boolean }> }>(await send('/ticket-categories'));
      if (mine !== seq.current) return;
      setCategories((body.data ?? []).filter((c) => c.isActive).map((c) => ({ id: c.id, name: c.name, parentId: c.parentId ?? null })));
      setError(null);
    } catch (err) {
      if (mine === seq.current) setError(loadErrorFromThrown(err));
    }
  }, [send]);
  useEffect(() => { void reload(); }, [reload]);
  return { categories, error, reload };
}

/** As a select lists them: a child after its parent, named "Parent / Child". */
export function categoryChoices(categories: readonly TicketCategory[]): Array<{ id: string; label: string }> {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const parentOf = (c: TicketCategory) => (c.parentId ? byId.get(c.parentId) : undefined);
  const placed = new Set<string>();
  const choices: Array<{ id: string; label: string }> = [];
  const place = (c: TicketCategory) => {
    if (placed.has(c.id)) return;
    placed.add(c.id);
    const parent = parentOf(c);
    choices.push({ id: c.id, label: parent ? `${parent.name} / ${c.name}` : c.name });
    for (const child of categories) if (child.parentId === c.id) place(child);
  };
  for (const c of categories) if (!parentOf(c)) place(c);
  // Parents that name each other: listed all the same.
  for (const c of categories) place(c);
  return choices;
}

const LABEL = 'text-sm font-medium';
export const TICKET_FIELD_CLASS = 'w-full rounded-md border bg-background px-2.5 py-1.5 text-sm';

interface FieldProps {
  id: string;
  testId: string;
  value: string;
  onChange: (value: string) => void;
}

export function TicketSubjectField({ id, testId, value, onChange, required = false, autoFocus = false }: FieldProps & { required?: boolean; autoFocus?: boolean }) {
  const { t } = useTranslation('tickets');
  return (
    <div>
      <label className={LABEL} htmlFor={id}>{t('createTicketPage.subject')}</label>
      <input id={id} value={value} onChange={(e) => onChange(e.target.value)} required={required} autoFocus={autoFocus} maxLength={SUBJECT_MAX} className={TICKET_FIELD_CLASS} data-testid={testId} />
    </div>
  );
}

/** `label` for a form whose text joins a description that the server writes. */
export function TicketDescriptionField({ id, testId, value, onChange, maxLength, rows, label, placeholder }: FieldProps & { maxLength: number; rows: number; label?: string; placeholder?: string }) {
  const { t } = useTranslation('common');
  return (
    <div>
      <label className={LABEL} htmlFor={id}>{label ?? t('labels.description')}</label>
      <textarea id={id} value={value} onChange={(e) => onChange(e.target.value)} maxLength={maxLength} rows={rows} placeholder={placeholder} className={TICKET_FIELD_CLASS} data-testid={testId} />
    </div>
  );
}

export function TicketPriorityField({ id, testId, value, onChange }: Omit<FieldProps, 'value' | 'onChange'> & { value: TicketPriority; onChange: (value: TicketPriority) => void }) {
  const { t } = useTranslation('tickets');
  return (
    <div>
      <label className={LABEL} htmlFor={id}>{t('createTicketPage.priority')}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value as TicketPriority)} className={TICKET_FIELD_CLASS} data-testid={testId}>
        {PRIORITIES.map((p) => <option key={p} value={p}>{t(/* i18n-dynamic */ `createTicketPage.priorityOptions.${p}`)}</option>)}
      </select>
    </div>
  );
}

export function TicketCategoryField({ id, testId, value, onChange, read, failedTestId = `${testId}-failed` }: FieldProps & { read: TicketCategories; failedTestId?: string }) {
  const { t } = useTranslation(['tickets', 'common']);
  const choices = useMemo(() => categoryChoices(read.categories), [read.categories]);
  return (
    <div>
      <label className={LABEL} htmlFor={id}>{t('createTicketPage.category')}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={TICKET_FIELD_CLASS} data-testid={testId}>
        <option value="">{t('common:labels.none')}</option>
        {choices.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
      </select>
      {read.error && <FieldReadFailed error={read.error} message={t('createTicketPage.categoriesFailed')} onRetry={read.reload} testId={failedTestId} />}
    </div>
  );
}

/** Under an optional field whose choices could not be read. A refusal has no Retry. */
export function FieldReadFailed({ error, message, onRetry, testId }: { error: LoadError; message: string; onRetry: () => unknown; testId: string }) {
  const { t } = useTranslation('common');
  if (error.kind !== 'forbidden') return <ReadFailed message={message} onRetry={onRetry} testId={testId} retryTestId={`${testId}-retry`} />;
  return <p role="alert" className="text-xs text-muted-foreground" data-testid={testId}>{message} {t('shared.accessDenied.message')}</p>;
}
