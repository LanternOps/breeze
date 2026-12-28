import { useCallback, useEffect, useMemo, useState, type JSX, type ReactNode } from 'react';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { readBody, useRead } from '../shared/states';
import ConversationDrawer, { type ConversationRef } from './ConversationDrawer';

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

/** Names the conversations behind the actions of a list, and opens the viewer's own. */
export function useConversations(sessionIds: readonly string[]): { conversationOf: ConversationOf; drawer: JSX.Element | null } {
  const viewerId = useAuthStore((s) => s.user?.id);
  const { can } = usePermissions();
  const mayRead = can('ai_sessions', 'use');
  const [opened, setOpened] = useState<ConversationRef | null>(null);

  const wanted = [...new Set(sessionIds)].sort();
  const read = useRead(wanted.length > 0 ? wanted.join(',') : null, async (key, signal) => {
    const missing = new Set(key.split(','));
    const found: SessionFacts[] = [];
    for (let page = 0; page < MAX_PAGES && missing.size > 0; page += 1) {
      const { data = [] } = await readBody<{ data?: SessionFacts[] }>(
        await fetchWithAuth(`/ai/admin/sessions?limit=${PAGE}${page ? `&offset=${page * PAGE}` : ''}`, { signal }));
      for (const session of data) if (missing.delete(session.id)) found.push(session);
      if (data.length < PAGE) break;
    }
    return found;
  });

  // The list keeps the ids then, so the reason would be lost.
  useEffect(() => {
    if (read.error) console.error('[useConversations] the conversation names could not be read', read.error);
  }, [read.error]);

  const known = useMemo(() => new Map((read.data ?? []).map((s) => [s.id, s])), [read.data]);
  const conversationOf = useCallback<ConversationOf>((sessionId) => {
    const session = known.get(sessionId);
    const title = session?.title || null;
    const own = mayRead && viewerId !== undefined && session?.userId === viewerId;
    return own ? { title, open: () => setOpened({ id: sessionId, title }) } : { title };
  }, [known, mayRead, viewerId]);

  return {
    conversationOf,
    drawer: opened && <ConversationDrawer conversation={opened} onClose={() => setOpened(null)} />,
  };
}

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
