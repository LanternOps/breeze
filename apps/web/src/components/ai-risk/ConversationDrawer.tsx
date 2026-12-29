import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { mapMessagesFromApi } from '../../stores/processStreamEvent';
import AiChatMessages from '../ai/AiChatMessages';
import TranscriptPurgedNotice from '../ai/TranscriptPurgedNotice';
import { Drawer } from '../shared/Drawer';
import { LoadErrorState, LoadingState, readBody, useRead } from '../shared/states';

export interface ConversationRef {
  id: string;
  title: string | null;
}

interface ConversationAnswer {
  session?: { transcriptPurgedAt?: string | null };
  messages?: Array<Record<string, unknown>>;
}

/** No question of the conversation itself is open here. */
const noop = () => {};

/**
 * One conversation of the viewer's own, to read: what was asked, answered and
 * run, without a composer. The card of a specialist run is the chat's own and
 * shows that run as it is now. `GET /ai/sessions/:id` answers only the person who held it, also after
 * it ended, so callers open it for nobody else.
 */
export default function ConversationDrawer({ conversation, onClose }: { conversation: ConversationRef; onClose: () => void }): JSX.Element {
  const { t } = useTranslation('ai');
  // By its id: the organization in the switcher must not narrow it.
  const read = useRead(`/ai/sessions/${encodeURIComponent(conversation.id)}`, async (url, signal) =>
    readBody<ConversationAnswer>(await fetchWithAuth(url, { signal, skipOrgIdInjection: true })));
  const messages = mapMessagesFromApi(read.data?.messages ?? []);
  const purgedAt = read.data?.session?.transcriptPurgedAt;

  return (
    <Drawer open onClose={onClose} title={conversation.title || t('conversationDrawer.untitled')} width="max-w-2xl" dataTestId="conversation-drawer">
      {messages.length > 0 ? (
        <AiChatMessages messages={messages} pendingApproval={null} onApprove={noop} onReject={noop} showTimeDividers />
      ) : (
        <div className="p-5 text-sm text-muted-foreground">
          {read.error?.kind === 'notFound' ? (
            <p role="alert" data-testid="conversation-drawer-gone">{t('conversationDrawer.notFound')}</p>
          ) : read.error ? (
            <LoadErrorState error={read.error} onRetry={read.reload} title={t('conversationDrawer.loadFailed')} testId="conversation-drawer-error" />
          ) : read.loading ? (
            <LoadingState layout="rows" testId="conversation-drawer-loading" />
          ) : purgedAt ? (
            <TranscriptPurgedNotice purgedAt={purgedAt} testId="conversation-drawer-purged" />
          ) : (
            <p data-testid="conversation-drawer-empty">{t('conversationDrawer.empty')}</p>
          )}
        </div>
      )}
    </Drawer>
  );
}
