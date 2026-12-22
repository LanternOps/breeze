import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listQuotes } from '../../../lib/api/quotes';
import { OrgCombobox } from '../shared/OrgCombobox';
import type { Quote } from './quoteTypes';

const LIMIT = 50;
const DEBOUNCE_MS = 300;

type Answer = { state: 'searching' | 'failed' } | { state: 'ready'; quotes: Quote[]; total: number };

/**
 * "Start from" in the new-quote dialog: any quote of the organization in view,
 * found on the server by number, title or customer. A blank quote is the default.
 */
export function QuoteSourcePicker({ value, onChange, orgId, orgName }: {
  value: Quote | null;
  onChange: (quote: Quote | null) => void;
  /** Pins the search to one organization; otherwise the header's scope applies. */
  orgId?: string;
  orgName: (id: string) => string;
}) {
  const { t } = useTranslation('billing');
  const [query, setQuery] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<Answer>({ state: 'searching' });
  const search = query.trim();

  useEffect(() => {
    // Matches of an older text are dropped at once, so Enter can never pick one.
    setAnswer({ state: 'searching' });
    let current = true;
    const timer = setTimeout(async () => {
      let next: Answer = { state: 'failed' };
      try {
        const res = await listQuotes({ orgId, search, limit: LIMIT, includeTotal: true });
        const body = res.ok ? (await res.json()) as { data?: Quote[]; total?: number } : null;
        if (body?.data) next = { state: 'ready', quotes: body.data, total: body.total ?? body.data.length };
      } catch {
        // Shown in the list, with Retry.
      }
      if (current) setAnswer(next);
    }, search ? DEBOUNCE_MS : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [orgId, search, attempt]);

  const label = (q: Quote) =>
    `${q.quoteNumber ?? t('quotes.page.bulkSend.unnumbered')}${q.title ? ` — ${q.title}` : ''} · ${orgName(q.orgId)}`;
  const quotes = answer.state === 'ready' ? answer.quotes : [];
  const blank = { id: '', name: t('quotes.page.create.startBlank') };
  const chosen = value && !quotes.some((q) => q.id === value.id) ? [{ id: value.id, name: label(value) }] : [];
  const found = quotes.map((q) => ({ id: q.id, name: label(q) }));
  // While searching the matches lead, and without a match the present choice does:
  // Enter takes the best match or changes nothing.
  const options = search ? [...found, ...chosen, blank] : [blank, ...chosen, ...found];

  let note = null;
  if (answer.state === 'searching') note = t('quotes.page.create.sourceSearching');
  else if (answer.state === 'failed') {
    note = (
      <>
        {t('quotes.page.create.sourceFailed')}{' '}
        <button
          type="button"
          onClick={() => setAttempt((n) => n + 1)}
          className="font-medium text-primary hover:underline"
          data-testid="quotes-create-source-retry"
        >
          {t('billingUi.listFooter.retry')}
        </button>
      </>
    );
  } else if (answer.quotes.length === 0 && search) note = t('quotes.page.create.sourceNoMatch');
  else if (answer.total > answer.quotes.length) note = t('billingUi.orgCombobox.capNote', { count: answer.quotes.length });

  return (
    <OrgCombobox
      options={options}
      value={value?.id ?? ''}
      onSelect={(id) => onChange(quotes.find((q) => q.id === id) ?? (id && value?.id === id ? value : null))}
      label={`${t('quotes.page.create.startFrom')}: ${value ? label(value) : blank.name}`}
      testId="quotes-create-source"
      onQueryChange={setQuery}
      searchPlaceholder={t('quotes.page.create.sourceSearch')}
      note={note}
    />
  );
}
