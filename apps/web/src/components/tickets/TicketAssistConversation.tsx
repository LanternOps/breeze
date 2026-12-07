import { useCallback, useEffect, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { Drawer } from '../shared/Drawer';

export interface AssistConversationMessage {
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; messages: AssistConversationMessage[]; truncated: boolean; shortened: boolean }
  | { kind: 'unavailable' }
  | { kind: 'error' };

interface Props {
  ticketId: string;
  open: boolean;
  onClose: () => void;
}

/**
 * Read-only view of the assistant conversation behind a Breeze Assist request
 * (#13240 W07). The text was written by the end user and the assistant on the
 * device, so it is rendered as plain text nodes only: no markdown, no links,
 * no HTML.
 */
export default function TicketAssistConversation({ ticketId, open, onClose }: Props) {
  const { t } = useTranslation('tickets');
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setState({ kind: 'loading' });
    void (async () => {
      try {
        const r = await fetchWithAuth(`/tickets/${ticketId}/assist-conversation`);
        if (cancelled) return;
        if (r.status === 404) { setState({ kind: 'unavailable' }); return; }
        if (!r.ok) { setState({ kind: 'error' }); return; }
        const body = await r.json() as { messages?: unknown; truncated?: unknown; shortened?: unknown };
        if (cancelled) return;
        if (!Array.isArray(body.messages)) { setState({ kind: 'error' }); return; }
        setState({
          kind: 'ready',
          messages: body.messages as AssistConversationMessage[],
          truncated: body.truncated === true,
          shortened: body.shortened === true,
        });
      } catch {
        if (!cancelled) setState({ kind: 'error' });
      }
    })();
    return () => { cancelled = true; };
  }, [open, ticketId, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={t('ticketFocus.requester.assist.conversation.title')}
      width="max-w-xl"
      dataTestId="ticket-assist-conversation"
    >
      <p className="border-b px-5 py-2 text-xs text-muted-foreground" data-testid="ticket-assist-conversation-provenance">
        {t('ticketFocus.requester.assist.conversation.provenance')}
      </p>
      <p className="-mt-px border-b px-5 pb-2 text-xs text-muted-foreground" data-testid="ticket-assist-conversation-scope">
        {t('ticketFocus.requester.assist.conversation.scope')}
      </p>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4" aria-busy={state.kind === 'loading'}>
        {state.kind === 'loading' && (
          <p className="text-sm text-muted-foreground" role="status" data-testid="ticket-assist-conversation-loading">
            {t('ticketFocus.requester.assist.conversation.loading')}
          </p>
        )}
        {state.kind === 'unavailable' && (
          <p className="text-sm text-muted-foreground" data-testid="ticket-assist-conversation-unavailable">
            {t('ticketFocus.requester.assist.conversation.notAvailable')}
          </p>
        )}
        {state.kind === 'error' && (
          <div className="space-y-2" role="alert" data-testid="ticket-assist-conversation-error">
            <p className="text-sm text-destructive">{t('ticketFocus.requester.assist.conversation.failed')}</p>
            <button
              type="button"
              onClick={retry}
              className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
              data-testid="ticket-assist-conversation-retry"
            >
              {t('common:actions.retry')}
            </button>
          </div>
        )}
        {state.kind === 'ready' && (
          <>
            {state.truncated && (
              <p className="mb-3 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-testid="ticket-assist-conversation-truncated">
                {t('ticketFocus.requester.assist.conversation.truncated')}
              </p>
            )}
            {state.shortened && (
              <p className="mb-3 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-testid="ticket-assist-conversation-shortened">
                {t('ticketFocus.requester.assist.conversation.shortened')}
              </p>
            )}
            {state.messages.length === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="ticket-assist-conversation-empty">
                {t('ticketFocus.requester.assist.conversation.empty')}
              </p>
            ) : (
              <ol className="space-y-3">
                {state.messages.map((m, i) => (
                  <li
                    key={`${m.createdAt}-${i}`}
                    className={`rounded-md border px-3 py-2 ${m.role === 'assistant' ? 'bg-muted/40' : 'bg-card'}`}
                    data-testid="ticket-assist-conversation-message"
                  >
                    <div className="mb-1 flex items-baseline gap-2 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {m.role === 'user' ? t('ticketFocus.requester.assist.conversation.roleUser') : t('ticketFocus.requester.assist.conversation.roleAssistant')}
                      </span>
                      <time className="ml-auto" dateTime={m.createdAt}>{formatDateTime(m.createdAt)}</time>
                    </div>
                    <p
                      dir="auto"
                      className="whitespace-pre-wrap break-words text-sm [overflow-wrap:anywhere]"
                      data-testid="ticket-assist-conversation-text"
                    >
                      {m.text}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </div>
    </Drawer>
  );
}
