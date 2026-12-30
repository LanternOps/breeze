import '@/lib/i18n';
import { useEffect, useRef, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Flag } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { usePermissions } from '@/lib/permissions';
import { asList } from '@/lib/asList';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatCurrency } from '@/lib/i18n/format';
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

/** One part of the list. It asks for one conversation more, to know whether older ones are left out. */
export const sessionsUrl = (flaggedOnly: boolean, page = 0): string =>
  `/ai/admin/sessions?limit=${SESSIONS_SHOWN + 1}${page ? `&offset=${page * SESSIONS_SHOWN}` : ''}${flaggedOnly ? '&flagged=true' : ''}`;

/**
 * The organization's conversations, newest first; older ones are read on
 * request. The parent gives it a new `key` for every new first part, so that
 * the older ones always continue the list they were asked for.
 */
export default function AiUsageSessions({ first, flaggedOnly }: { first: SessionRow[]; flaggedOnly: boolean }): JSX.Element {
  const { t } = useTranslation('settings');
  const [rows, setRows] = useState(() => first.slice(0, SESSIONS_SHOWN));
  const [pages, setPages] = useState(1);
  const [hasOlder, setHasOlder] = useState(first.length > SESSIONS_SHOWN);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const gone = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    gone.current = controller;
    return () => controller.abort();
  }, []);

  const loadOlder = async () => {
    const signal = gone.current?.signal;
    if (busy || !signal) return;
    setBusy(true);
    setFailed(false);
    try {
      const { data = [] } = await readBody<SessionsAnswer>(await fetchWithAuth(sessionsUrl(flaggedOnly, pages), { signal }));
      if (signal.aborted) return;
      setRows((shown) => {
        // A conversation started meanwhile moves the others down, so the parts can overlap.
        const known = new Set(shown.map((row) => row.id));
        return [...shown, ...data.slice(0, SESSIONS_SHOWN).filter((row) => !known.has(row.id))];
      });
      setPages((n) => n + 1);
      setHasOlder(data.length > SESSIONS_SHOWN);
    } catch (err) {
      if (signal.aborted) return;
      console.error('[AiUsageSessions] older conversations could not be read', err);
      setFailed(true);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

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
              <th className="px-4 py-2">{t('aiUsagePage.title')}</th>
              <th className="px-4 py-2">{t('common:labels.user')}</th>
              <th className="px-4 py-2">{t('aiUsagePage.model')}</th>
              <th className="px-4 py-2 text-right">{t('aiUsagePage.turns')}</th>
              <th className="px-4 py-2 text-right">{t('aiUsagePage.cost')}</th>
              <th className="px-4 py-2">{t('aiUsagePage.status')}</th>
              <th className="px-4 py-2">{t('aiUsagePage.flagged')}</th>
              <th className="px-4 py-2">{t('aiUsagePage.created')}</th>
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
      {hasOlder && (
        <div className="flex flex-wrap items-center gap-3 border-t px-4 py-3 text-sm text-muted-foreground">
          <p data-testid="ai-usage-sessions-truncated">{t('aiUsagePage.sessionsTruncated', { count: rows.length })}</p>
          {failed ? (
            <ReadFailed message={t('aiUsagePage.olderLoadFailed')} onRetry={loadOlder} testId="ai-usage-sessions-more-failed" />
          ) : (
            <button
              type="button"
              data-testid="ai-usage-sessions-more"
              aria-disabled={busy || undefined}
              onClick={() => void loadOlder()}
              className="rounded-md border px-3 py-1 text-sm font-medium text-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {busy ? t('common:states.loading') : t('aiUsagePage.loadOlder')}
            </button>
          )}
        </div>
      )}
      {opened && <ConversationDrawer conversation={opened} onClose={() => setOpened(null)} />}
    </>
  );
}
