import '@/lib/i18n';
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { Flag } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { usePermissions } from '@/lib/permissions';
import { asList } from '@/lib/asList';
import { writeHashKeys } from '@/lib/hashParams';
import { navigateTo } from '@/lib/navigation';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatCurrency, formatNumber } from '@/lib/i18n/format';
import { ObjectList, type ListColumn, type ListQueryState, type ListSource } from '../shared/list';
import ReadFailed from '../shared/ReadFailed';
import { EmptyState, MissingValue, OrgRequiredState, readBody, useRead } from '../shared/states';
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

interface SessionsAnswer {
  data?: SessionRow[];
  organizationRequired?: boolean;
}

/** The list asks for one session more than it shows, and the route gives at most 100. */
const PAGE_SIZES = [10, 25, 50] as const;
const DEFAULT_COLUMNS = ['title', 'user', 'model', 'turns', 'cost', 'status', 'flaggedAt', 'createdAt'];
/** The columns that the route sorts by. Without one its own order holds, newest first. */
const SORT_KEYS = ['title', 'model', 'turns', 'cost', 'status', 'flaggedAt', 'createdAt'];
const FLAGGED = 'flagged';
/** The view of the figures above stands in front of these keys. */
const HASH_PREFIX = 'sessions';

/** Takes the page out of the address, and tells the list (a plain rewrite of the address does not). */
function toFirstPage(): void {
  const { pathname, search, hash } = window.location;
  void navigateTo(`${pathname}${search}${writeHashKeys(hash, { [`${HASH_PREFIX}.page`]: null }, []) || '#'}`, { replace: true });
}

type SessionsQuery = { url: string; offset: number; size: number };

/** One page. It asks for one session more, to know whether others follow: the route sends no total. */
function toQuery({ page, pageSize, sort, cls }: ListQueryState): SessionsQuery {
  const offset = (page - 1) * pageSize;
  const params = new URLSearchParams({ limit: String(pageSize + 1) });
  if (offset) params.set('offset', String(offset));
  if (cls === FLAGGED) params.set('flagged', 'true');
  if (sort) {
    params.set('sort', sort.key);
    params.set('order', sort.dir);
  }
  return { url: `/ai/admin/sessions?${params.toString()}`, offset, size: pageSize };
}

/**
 * The organization's AI sessions, newest first or in the chosen order, page by
 * page from the server. `scope` is the organization, or `all`: another one is
 * another list.
 */
export default function AiUsageSessions({ scope }: { scope: string }): JSX.Element {
  const { t } = useTranslation('settings');
  /** The server lists sessions of one organization only, and none was chosen. */
  const [orgRequired, setOrgRequired] = useState(false);
  const [hasPeople, setHasPeople] = useState(false);
  const source = useMemo<ListSource<SessionRow, SessionsQuery>>(() => ({
    kind: 'server',
    toServerQuery: toQuery,
    load: async ({ url, offset, size }, signal) => {
      const { data = [], organizationRequired = false } = await readBody<SessionsAnswer>(await fetchWithAuth(url, { signal }));
      const rows = data.slice(0, size);
      if (!signal.aborted) {
        setOrgRequired(organizationRequired);
        if (rows.some((row) => row.userId)) setHasPeople(true);
        // A link can name a page that is no longer there. How many there are is not known, so it leads to the first.
        if (offset > 0 && rows.length === 0) toFirstPage();
      }
      return { rows, total: data.length > size || (offset > 0 && rows.length === 0) ? null : offset + rows.length };
    },
  }), []);

  // The rows hold only the person's id.
  const viewer = useAuthStore((s) => s.user);
  const { can } = usePermissions();
  const people = useRead<Array<{ id: string; name?: string | null; email?: string | null }>>(
    can('users', 'read') && hasPeople ? '/users' : null,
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
  const openedIn = useRef(scope);
  useEffect(() => {
    if (openedIn.current !== scope) setOpened(null);
    openedIn.current = scope;
  }, [scope]);
  const isOwn = (s: SessionRow) => viewer?.id !== undefined && s.userId === viewer.id && can('ai_sessions', 'use');

  const titleOf = (s: SessionRow) => {
    if (s.title) return s.title;
    if (s.transcriptPurgedAt) return t('ai:transcriptRetention.removedLabel');
    return s.contentWithheld ? t('aiUsagePage.titleWithheld') : t('aiUsagePage.untitled');
  };

  const columns: ListColumn<SessionRow>[] = [
    {
      id: 'title', label: t('aiUsagePage.title'), sortKey: 'title', locked: true, card: 'title',
      cell: (s) => (
        <div className="min-w-0 md:max-w-[200px]" data-testid={`ai-usage-session-title-${s.id}`}>
          <ConversationName
            className="block max-w-full truncate"
            conversation={{ open: isOwn(s) ? () => setOpened({ id: s.id, title: titleOf(s) }) : undefined }}
            testId={`ai-usage-session-open-${s.id}`}
          >
            {titleOf(s)}
          </ConversationName>
        </div>
      ),
    },
    {
      id: 'user', label: t('common:labels.user'), card: 'subtitle',
      cell: (s) => <div className="min-w-0 break-words md:max-w-[180px]" data-testid={`ai-usage-session-person-${s.id}`}>{person(s.userId)}</div>,
    },
    { id: 'model', label: t('aiUsagePage.model'), sortKey: 'model', cell: (s) => <div className="min-w-0 break-words text-muted-foreground md:max-w-[180px]">{s.model}</div> },
    { id: 'turns', label: t('aiUsagePage.turns'), sortKey: 'turns', align: 'right', cell: (s) => formatNumber(s.turnCount) },
    { id: 'cost', label: t('aiUsagePage.cost'), sortKey: 'cost', align: 'right', cell: (s) => formatCurrency(s.totalCostCents / 100) },
    {
      id: 'status', label: t('aiUsagePage.status'), sortKey: 'status',
      cell: (s) => (
        <span data-testid={`ai-usage-session-status-${s.id}`} className={`inline-block rounded-full px-2 py-0.5 text-xs ${
          s.status === 'active' ? 'bg-success/15 text-success-ink' :
          s.status === 'closed' ? 'bg-muted text-muted-foreground' :
          'bg-warning/15 text-warning-ink'
        }`}>
          {t(/* i18n-dynamic */ `aiUsagePage.sessionStatus.${s.status}`, { defaultValue: s.status })}
        </span>
      ),
    },
    {
      id: 'flaggedAt', label: t('aiUsagePage.flagged'), sortKey: 'flaggedAt',
      cell: (s) => (s.flaggedAt ? (
        <div className="md:max-w-[200px]">
          <span
            className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-xs text-warning-ink"
            data-testid={`ai-usage-session-flag-${s.id}`}
          >
            <Flag className="h-3 w-3" aria-hidden />
            {t('aiUsagePage.flagged')}
          </span>
          {s.flagReason && <p className="mt-1 break-words text-xs text-muted-foreground">{s.flagReason}</p>}
        </div>
      ) : null),
    },
    { id: 'createdAt', label: t('aiUsagePage.created'), sortKey: 'createdAt', cell: (s) => <span className="text-muted-foreground">{formatDateTime(s.createdAt)}</span> },
  ];
  const nothing = (title: string) => (orgRequired
    ? <OrgRequiredState description={t('aiUsagePage.selectOrgForSessions')} testId="ai-usage-sessions-org-required" />
    : <EmptyState title={title} testId="ai-usage-sessions-empty" />);

  return (
    <div className="space-y-3">
      {/* After a refusal Retry cannot help: the names then read "Name not available". */}
      {people.error && people.error.kind !== 'forbidden' && (
        <ReadFailed message={t('aiUsagePage.peopleLoadFailed')} onRetry={people.reload} testId="ai-usage-people-failed" />
      )}
      <ObjectList<SessionRow, SessionsQuery>
        listId="ai-usage-sessions"
        hashPrefix={HASH_PREFIX}
        label={t('aiUsagePage.recentSessions')}
        object={t('common:stateParts.objects.sessions')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        source={source}
        sourceKey={scope}
        pageSizes={PAGE_SIZES}
        sortAllowed={(key) => SORT_KEYS.includes(key)}
        getRowId={(s) => s.id}
        getRowLabel={titleOf}
        rowSelection={false}
        toolbar={(api) => (
          <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={api.cls === FLAGGED}
              onChange={(e) => api.setClass(e.target.checked ? FLAGGED : null)}
              className="rounded border-border"
            />
            {t('aiUsagePage.showFlaggedOnly')}
          </label>
        )}
        states={{ empty: nothing(t('aiUsagePage.noAISessionsYet')), noMatch: nothing(t('aiUsagePage.noFlaggedSessions')) }}
        testId="ai-usage-sessions"
      />
      {opened && <ConversationDrawer conversation={opened} onClose={() => setOpened(null)} />}
    </div>
  );
}
