import '@/lib/i18n';
import { useEffect, useRef, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Flag } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { usePermissions } from '@/lib/permissions';
import { asList } from '@/lib/asList';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatCurrency } from '@/lib/i18n/format';
import { addSortParams, nextTableSort, sortColumns, type TableSort } from '@/lib/tableSort';
import { SortableTh } from '../shared/SortableTh';
import ReadFailed from '../shared/ReadFailed';
import { MissingValue, readBody, useRead } from '../shared/states';
import { UserLink } from '../remote/UserLink';
import ConversationDrawer, { type ConversationRef } from '../ai-risk/ConversationDrawer';
import { ConversationName } from '../ai-risk/useConversations';

export interface SessionRow {
  id: string;
  /** Null for a conversation that no Breeze user holds. */
  userId: string | null;
  title: string | null;
  /** The viewer may not read the conversation's texts; `title` is null then. */
  contentWithheld?: boolean;
  model: string;
  turnCount: number;
  totalCostCents: number;
  status: string;
  flaggedAt: string | null;
  flaggedBy: string | null;
  flagReason: string | null;
  createdAt: string;
  /** Set when transcript retention emptied the session (#4342 W4). */
  transcriptPurgedAt?: string | null;
}

export interface SessionsAnswer {
  data?: SessionRow[];
  organizationRequired?: boolean;
}

const SESSIONS_SHOWN = 50;

/** The columns that the route sorts by; null is its own order, newest first. */
export type SessionSort = TableSort<'title' | 'model' | 'turns' | 'cost' | 'status' | 'flaggedAt' | 'createdAt'> | null;

/** One part of the list. It asks for one conversation more, to know whether others are left out. */
export function sessionsUrl(flaggedOnly: boolean, sort: SessionSort = null, page = 0): string {
  const params = new URLSearchParams({ limit: String(SESSIONS_SHOWN + 1) });
  if (page) params.set('offset', String(page * SESSIONS_SHOWN));
  if (flaggedOnly) params.set('flagged', 'true');
  addSortParams(params, sort);
  return `/ai/admin/sessions?${params.toString()}`;
}

/**
 * The organization's conversations, newest first or in the chosen order; the
 * next part is read on request. The parent gives it a new `key` for every new
 * first part, so that the next ones always continue the list they were asked
 * for. A new order is read here, so that the table and the focus stay.
 */
export default function AiUsageSessions({ first, flaggedOnly, sort: firstSort, onSorted }: {
  first: SessionRow[];
  flaggedOnly: boolean;
  /** The order of `first`. */
  sort: SessionSort;
  /** The order of the rows changed; the parent asks for its next first part in it. */
  onSorted: (sort: SessionSort) => void;
}): JSX.Element {
  const { t } = useTranslation('settings');
  const [rows, setRows] = useState(() => first.slice(0, SESSIONS_SHOWN));
  const [pages, setPages] = useState(1);
  const [hasOlder, setHasOlder] = useState(first.length > SESSIONS_SHOWN);
  const [busy, setBusy] = useState(false);
  /** The order of the rows on screen, and the one asked for last. */
  const [sort, setSort] = useState(firstSort);
  const [wanted, setWanted] = useState(firstSort);
  /** The part that could not be read. */
  const [failed, setFailed] = useState<{ page: number; sort: SessionSort } | null>(null);
  const reading = useRef<AbortController | null>(null);
  useEffect(() => () => reading.current?.abort(), []);

  /** Only the newest request counts. A first part replaces the rows, a later one is added. */
  const read = async (page: number, order: SessionSort) => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const { signal } = controller;
    setWanted(order);
    setBusy(true);
    setFailed(null);
    try {
      const { data = [] } = await readBody<SessionsAnswer>(await fetchWithAuth(sessionsUrl(flaggedOnly, order, page), { signal }));
      if (signal.aborted) return;
      const part = data.slice(0, SESSIONS_SHOWN);
      setRows((shown) => {
        if (page === 0) return part;
        // A conversation started meanwhile moves the others down, so the parts can overlap.
        const known = new Set(shown.map((row) => row.id));
        return [...shown, ...part.filter((row) => !known.has(row.id))];
      });
      setPages(page + 1);
      setHasOlder(data.length > SESSIONS_SHOWN);
      if (page === 0) {
        setSort(order);
        onSorted(order);
      }
    } catch (err) {
      if (signal.aborted) return;
      console.error('[AiUsageSessions] conversations could not be read', err);
      setWanted(sort);
      setFailed({ page, sort: order });
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  const loadOlder = () => { if (!busy) void read(pages, sort); };
  const column = sortColumns(sort, (key) => void read(0, nextTableSort(wanted, key)), 'ai-usage-sessions');
  const newestFirst = sort === null || (sort.key === 'createdAt' && sort.direction === 'desc');

  // The rows hold only the person's id.
  const viewer = useAuthStore((s) => s.user);
  const { can } = usePermissions();
  const people = useRead<Array<{ id: string; name?: string | null; email?: string | null }>>(
    can('users', 'read') && rows.some((row) => row.userId) ? '/users' : null,
    async (url, signal) => asList(await readBody(await fetchWithAuth(url, { signal })), 'users'),
  );
  const person = (userId: string | null) => {
    if (!userId) return <MissingValue reason="notApplicable" />;
    const known = people.data?.find((user) => user.id === userId) ?? (viewer?.id === userId ? viewer : undefined);
    const name = known?.name || known?.email;
    if (name) return <UserLink id={userId} name={name} />;
    return <span className="text-muted-foreground">{people.loading ? t('common:states.loading') : t('aiUsagePage.personUnknown')}</span>;
  };

  // `GET /ai/sessions/:id` answers only the person who held the conversation.
  const [opened, setOpened] = useState<ConversationRef | null>(null);
  const isOwn = (s: SessionRow) => viewer?.id !== undefined && s.userId === viewer.id && can('ai_sessions', 'use');

  const titleOf = (s: SessionRow) => {
    if (s.title) return s.title;
    if (s.transcriptPurgedAt) return t('ai:transcriptRetention.removedLabel');
    return s.contentWithheld ? t('aiUsagePage.titleWithheld') : t('aiUsagePage.untitled');
  };

  return (
    <>
      {/* After a refusal Retry cannot help: the names then read "Name not available". */}
      {people.error && people.error.kind !== 'forbidden' && (
        <div className="px-4 pt-3">
          <ReadFailed message={t('aiUsagePage.peopleLoadFailed')} onRetry={people.reload} testId="ai-usage-people-failed" />
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <SortableTh {...column('title', t('aiUsagePage.title'))} className="px-4 py-2 font-semibold" />
              <th className="px-4 py-2">{t('common:labels.user')}</th>
              <SortableTh {...column('model', t('aiUsagePage.model'))} className="px-4 py-2 font-semibold" />
              <SortableTh {...column('turns', t('aiUsagePage.turns'))} align="right" className="px-4 py-2 font-semibold" />
              <SortableTh {...column('cost', t('aiUsagePage.cost'))} align="right" className="px-4 py-2 font-semibold" />
              <SortableTh {...column('status', t('aiUsagePage.status'))} className="px-4 py-2 font-semibold" />
              <SortableTh {...column('flaggedAt', t('aiUsagePage.flagged'))} className="px-4 py-2 font-semibold" />
              <SortableTh {...column('createdAt', t('aiUsagePage.created'))} className="px-4 py-2 font-semibold" />
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id} className={`border-b last:border-0 hover:bg-muted/20 ${s.flaggedAt ? 'border-l-2 border-l-amber-500' : ''}`}>
                <td className="px-4 py-2.5 max-w-[200px]" data-testid={`ai-usage-session-title-${s.id}`}>
                  <ConversationName
                    className="block max-w-full truncate"
                    conversation={{ open: isOwn(s) ? () => setOpened({ id: s.id, title: titleOf(s) }) : undefined }}
                    testId={`ai-usage-session-open-${s.id}`}
                  >
                    {titleOf(s)}
                  </ConversationName>
                </td>
                <td className="px-4 py-2.5 max-w-[180px]" data-testid={`ai-usage-session-person-${s.id}`}>{person(s.userId)}</td>
                <td className="px-4 py-2.5 text-muted-foreground text-xs">{s.model.split('-').slice(0, 2).join(' ')}</td>
                <td className="px-4 py-2.5 text-right">{s.turnCount}</td>
                <td className="px-4 py-2.5 text-right">{formatCurrency(s.totalCostCents / 100)}</td>
                <td className="px-4 py-2.5">
                  <span data-testid={`ai-usage-session-status-${s.id}`} className={`inline-block rounded-full px-2 py-0.5 text-xs ${
                    s.status === 'active' ? 'bg-green-500/20 text-green-400' :
                    s.status === 'closed' ? 'bg-gray-500/20 text-gray-400' :
                    'bg-yellow-500/20 text-yellow-400'
                  }`}>
                    {t(/* i18n-dynamic */ `aiUsagePage.sessionStatus.${s.status}`, { defaultValue: s.status })}
                  </span>
                </td>
                <td className="max-w-[200px] px-4 py-2.5">
                  {s.flaggedAt ? (
                    <span
                      className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-xs text-amber-400"
                      data-testid={`ai-usage-session-flag-${s.id}`}
                    >
                      <Flag className="h-3 w-3" />
                      {t('aiUsagePage.flagged')}</span>
                  ) : null}
                  {s.flaggedAt && s.flagReason && <p className="mt-1 break-words text-xs text-muted-foreground">{s.flagReason}</p>}
                </td>
                <td className="px-4 py-2.5 text-muted-foreground text-xs">
                  {formatDateTime(s.createdAt)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(hasOlder || failed) && (
        <div className="flex flex-wrap items-center gap-3 border-t px-4 py-3 text-sm text-muted-foreground">
          {hasOlder && <p data-testid="ai-usage-sessions-truncated">
            {newestFirst ? t('aiUsagePage.sessionsTruncated', { count: rows.length }) : t('aiUsagePage.sessionsTruncatedSorted', { count: rows.length })}
          </p>}
          {failed ? (
            <ReadFailed
              message={failed.page > 0 && newestFirst ? t('aiUsagePage.olderLoadFailed') : t('aiUsagePage.sessionsLoadFailed')}
              onRetry={() => void read(failed.page, failed.sort)}
              testId="ai-usage-sessions-more-failed"
            />
          ) : (
            <button
              type="button"
              data-testid="ai-usage-sessions-more"
              aria-disabled={busy || undefined}
              onClick={loadOlder}
              className="rounded-md border px-3 py-1 text-sm font-medium text-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {busy ? t('common:states.loading') : newestFirst ? t('aiUsagePage.loadOlder') : t('aiUsagePage.loadMore')}
            </button>
          )}
        </div>
      )}
      {opened && <ConversationDrawer conversation={opened} onClose={() => setOpened(null)} />}
    </>
  );
}
