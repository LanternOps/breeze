import { useEffect, useRef, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';
import ConversationDrawer, { type ConversationRef } from '../ai-risk/ConversationDrawer';
import ReadFailed from '../shared/ReadFailed';
import { ReadRegion, readBody, useRead } from '../shared/states';

interface HeldConversation {
  sessionId: string;
  orgId: string;
  attachedAt: string;
  title: string | null;
}
interface HeldPage {
  data: HeldConversation[];
  nextCursor: string | null;
}

/** Newest first. By the thread's id: the organization in the switcher must not narrow it. */
const readPage = async (threadId: string, cursor: string | null, signal: AbortSignal): Promise<HeldPage> =>
  readBody<HeldPage>(await fetchWithAuth(
    `/wisp/thread/${encodeURIComponent(threadId)}/sessions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
    { signal, skipOrgIdInjection: true },
  ));

/**
 * What stays readable once a delegation has ended: the person's own
 * conversations with Wisp. The server answers its timeline and activity only
 * for a delegation that is still valid, so Wisp's posts are not here.
 */
export default function WispEndedConversations({ threadId }: { threadId: string }): JSX.Element {
  const { t } = useTranslation('ai');
  const read = useRead(threadId, (id, signal) => readPage(id, null, signal));
  return (
    <section className="space-y-2" data-testid="wisp-ended-conversations">
      <h2 className="text-sm font-medium">{t('wisp.home.endedConversations')}</h2>
      <ReadRegion read={read} label={t('wisp.home.endedConversations')} errorTitle={t('wisp.home.endedConversationsFailed')} layout="rows" testId="wisp-ended-conversations">
        {(first) => (first.data.length === 0
          ? <p className="text-sm text-muted-foreground">{t('wisp.home.endedConversationsEmpty')}</p>
          : <ConversationList key={read.loadedAt?.getTime()} threadId={threadId} first={first} />)}
      </ReadRegion>
    </section>
  );
}

function ConversationList({ threadId, first }: { threadId: string; first: HeldPage }): JSX.Element {
  const { t } = useTranslation('ai');
  const organizations = useOrgStore((s) => s.organizations);
  const [rows, setRows] = useState(first.data);
  const [cursor, setCursor] = useState(first.nextCursor);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [opened, setOpened] = useState<ConversationRef | null>(null);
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
      const page = await readPage(threadId, cursor, signal);
      if (signal.aborted) return;
      setRows((shown) => [...shown, ...page.data]);
      setCursor(page.nextCursor);
    } catch (err) {
      if (signal.aborted) return;
      console.error('[WispEndedConversations] older conversations could not be read', err);
      setFailed(true);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  return (
    <>
      <ul className="divide-y rounded-md border">
        {rows.map((row) => {
          const org = (organizations ?? []).find((o) => o.id === row.orgId)?.name;
          return (
            <li key={row.sessionId}>
              <button
                type="button"
                onClick={() => setOpened({ id: row.sessionId, title: row.title })}
                className="w-full px-3 py-2 text-left hover:bg-muted"
                data-testid={`wisp-ended-conversation-${row.sessionId}`}
              >
                <span className="block break-words text-sm font-medium">{row.title || t('conversationDrawer.untitled')}</span>
                <span className="block text-xs text-muted-foreground">{[formatDateTime(row.attachedAt), org].filter(Boolean).join(' · ')}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {cursor && (failed ? (
        <ReadFailed message={t('wisp.home.endedConversationsFailed')} onRetry={loadOlder} testId="wisp-ended-conversations-older-failed" />
      ) : (
        <button
          type="button"
          aria-disabled={busy || undefined}
          onClick={() => void loadOlder()}
          className="rounded-md border px-3 py-1 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid="wisp-ended-conversations-older"
        >
          {busy ? t('common:states.loading') : t('wisp.home.endedConversationsOlder')}
        </button>
      ))}
      {opened && <ConversationDrawer conversation={opened} onClose={() => setOpened(null)} />}
    </>
  );
}
