import { useCallback, useEffect, useMemo, useRef, type JSX, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { orgScopeStamp } from '@/lib/orgScopeStamp';
import { usePermissions } from '@/lib/permissions';
import { pushUrl, replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import ReadFailed from '../shared/ReadFailed';
import { loadErrorFromThrown, readBody, useRead } from '../shared/states';
import ConversationDrawer from './ConversationDrawer';

/** What a list says about the conversation behind an action. */
export interface KnownConversation {
  /** Null while it is not known, or when the viewer may not read it. */
  title: string | null;
  /** Set only for a conversation the viewer can read: one of their own. */
  open?: () => void;
}
export type ConversationOf = (sessionId: string) => KnownConversation;

interface SessionFacts {
  id: string;
  userId: string | null;
  title: string | null;
}

const PAGE = 100;
/** The newest conversations looked through for the ones asked for; the rest keep their id. */
const MAX_PAGES = 5;

const CONVERSATION_KEY = 'conversation';
/** On the history entry that opening a conversation added: its id. */
const OPENED_MARK = 'aiRiskConversationOpened';

export interface Conversations {
  conversationOf: ConversationOf;
  drawer: JSX.Element | null;
  /** Says that titles could not be read, with Retry; null when none failed. */
  notice: JSX.Element | null;
  /** The title of at least one of the conversations is not known, for whatever reason. */
  titlesIncomplete: boolean;
}

/**
 * Names the conversations behind the actions of a list, and opens the viewer's
 * own. The open one is in the address (`conversation=<id>` beside the tab), so
 * that Back closes it; closing it takes back the entry that opening added.
 * From a link only a conversation of the viewer's own opens.
 * `sessionIds` is null where the page lists no conversations.
 */
export function useConversations(sessionIds: readonly string[] | null, tabs: readonly string[]): Conversations {
  const { t } = useTranslation('ai');
  const viewerId = useAuthStore((s) => s.user?.id);
  const { can } = usePermissions();
  const mayRead = can('ai_sessions', 'use');
  const [hashId, setOpenId] = useHashState<string | null>(null, (hash) =>
    parseHashGrammar(hash, tabs).params[CONVERSATION_KEY]?.[0] ?? null);
  const openId = sessionIds ? hashId : null;

  // What was read stays when a later page, or a later read, fails.
  const seen = useRef({ scope: orgScopeStamp(), sessions: new Map<string, SessionFacts>() });
  const wanted = [...new Set([...(sessionIds ?? []), ...(openId ? [openId] : [])])].sort();
  const read = useRead(wanted.length > 0 ? wanted.join(',') : null, async (key, signal) => {
    if (seen.current.scope !== orgScopeStamp()) seen.current = { scope: orgScopeStamp(), sessions: new Map() };
    const { sessions } = seen.current;
    const missing = new Set(key.split(',').filter((id) => !sessions.has(id)));
    try {
      for (let page = 0; page < MAX_PAGES && missing.size > 0; page += 1) {
        const { data = [] } = await readBody<{ data?: SessionFacts[] }>(
          await fetchWithAuth(`/ai/admin/sessions?limit=${PAGE}${page ? `&offset=${page * PAGE}` : ''}`, { signal }));
        if (signal.aborted) break;
        for (const session of data) if (missing.delete(session.id)) sessions.set(session.id, session);
        if (data.length < PAGE) break;
      }
    } catch (err) {
      // Null: the session ended, and the auth redirect takes over.
      if (signal.aborted || !loadErrorFromThrown(err)) throw err;
      console.error('[useConversations] the conversation titles could not all be read', err);
      return { failed: true };
    }
    return { failed: false };
  });

  // A new `read.data` means that `seen` may hold more.
  const known = useMemo(() => new Map(seen.current.sessions), [read.data]);
  const isOwn = useCallback((sessionId: string) =>
    mayRead && viewerId !== undefined && known.get(sessionId)?.userId === viewerId, [known, mayRead, viewerId]);
  const conversationOf = useCallback<ConversationOf>((sessionId) => {
    const title = known.get(sessionId)?.title || null;
    if (!isOwn(sessionId)) return { title };
    return {
      title,
      open: () => {
        setOpenId(sessionId);
        pushUrl(addressWith(sessionId, tabs), { [OPENED_MARK]: sessionId });
      },
    };
  }, [known, isOwn, setOpenId, tabs]);

  // The step back comes later than the close: a second close may not step again.
  const steppingBack = useRef(false);
  useEffect(() => {
    const arrived = () => { steppingBack.current = false; };
    window.addEventListener('hashchange', arrived);
    return () => window.removeEventListener('hashchange', arrived);
  }, []);
  const close = () => {
    setOpenId(null);
    if (steppingBack.current) return;
    if (openId && (window.history.state as Record<string, unknown> | null)?.[OPENED_MARK] === openId) {
      steppingBack.current = true;
      window.history.back();
      return;
    }
    replaceUrl(addressWith(null, tabs));
  };

  return {
    conversationOf,
    drawer: openId && isOwn(openId)
      ? <ConversationDrawer key={openId} conversation={{ id: openId, title: known.get(openId)?.title ?? null }} onClose={close} />
      : null,
    notice: read.data?.failed ? (
      <ReadFailed
        variant="warning"
        message={t('conversationDrawer.titlesFailed')}
        onRetry={read.reload}
        retrying={read.loading}
        testId="ai-risk-titles-failed"
        retryTestId="ai-risk-titles-retry"
      />
    ) : null,
    titlesIncomplete: wanted.some((id) => !known.has(id)),
  };
}

const addressWith = (id: string | null, tabs: readonly string[]): string =>
  `${window.location.pathname}${window.location.search}${writeHashKeys(window.location.hash, { [CONVERSATION_KEY]: id ? [id] : null }, tabs)}`;

/** A conversation's name: a button when it can be opened, else plain text. */
export function ConversationName({ conversation, testId, className = 'break-words', children }: {
  conversation?: Pick<KnownConversation, 'open'>;
  testId: string;
  className?: string;
  children: ReactNode;
}): JSX.Element {
  if (!conversation?.open) return <span className={className} data-testid={testId}>{children}</span>;
  return (
    <button type="button" onClick={conversation.open} className={`${className} text-left text-primary hover:underline`} data-testid={testId}>
      {children}
    </button>
  );
}
