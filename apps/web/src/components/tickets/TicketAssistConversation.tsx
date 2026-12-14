import { useCallback, useEffect, useId, useRef, useState } from 'react';
import '@/lib/i18n';
import { Trans, useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { Drawer } from '../shared/Drawer';
import { EntityLink } from '../shared/EntityLink';

export interface AssistConversationMessage {
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
}

/** The ticket a conversation was started on, when it is not the one being viewed (#13496). */
export interface AssistConversationSource {
  ticketId: string;
  ticketNumber: string | null;
}

/** Another conversation in the same request family, fetched through its own ticket. */
export interface RelatedAssistConversation {
  requestId: string;
  ticketId: string;
  ticketNumber: string | null;
  startedAt: string;
}

type LoadState =
  | { kind: 'loading' }
  | {
    kind: 'ready';
    messages: AssistConversationMessage[];
    truncated: boolean;
    shortened: boolean;
    source: AssistConversationSource | null;
  }
  | { kind: 'unavailable' }
  | { kind: 'error' };

function parseSource(raw: unknown): AssistConversationSource | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.ticketId !== 'string' || r.ticketId === '') return null;
  return { ticketId: r.ticketId, ticketNumber: typeof r.ticketNumber === 'string' && r.ticketNumber !== '' ? r.ticketNumber : null };
}

function parseRelated(raw: unknown): RelatedAssistConversation[] {
  if (!Array.isArray(raw)) return [];
  const out: RelatedAssistConversation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.ticketId !== 'string' || r.ticketId === '' || typeof r.startedAt !== 'string') continue;
    out.push({
      requestId: typeof r.requestId === 'string' ? r.requestId : r.ticketId,
      ticketId: r.ticketId,
      ticketNumber: typeof r.ticketNumber === 'string' && r.ticketNumber !== '' ? r.ticketNumber : null,
      startedAt: r.startedAt,
    });
  }
  return out;
}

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
 *
 * #13496: after a merge or a continued request the conversation may have been
 * started on another ticket (`source`), and the request family may hold other
 * conversations (`related`). Selecting one loads it in this same drawer; the
 * list belongs to the ticket the drawer was opened on and stays put. Both
 * fields are optional: an API without them renders exactly as before.
 */
export default function TicketAssistConversation({ ticketId, open, onClose }: Props) {
  const { t } = useTranslation('tickets');
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  // Both are tagged with the ticket the drawer was opened on, so a switch of
  // the workbench to another ticket drops them without a reset effect.
  const [selected, setSelected] = useState<{ homeTicketId: string; entry: RelatedAssistConversation } | null>(null);
  const [family, setFamily] = useState<{ homeTicketId: string; related: RelatedAssistConversation[] } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const headingRef = useRef<HTMLHeadingElement>(null);
  const relatedHeadingId = useId();

  const current = selected && selected.homeTicketId === ticketId ? selected.entry : null;
  const related = family && family.homeTicketId === ticketId ? family.related : [];
  const viewTicketId = current?.ticketId ?? ticketId;

  // Reopening starts on this ticket's conversation, with no list until this
  // ticket's own answer arrives.
  useEffect(() => {
    if (!open) { setSelected(null); setFamily(null); setAnnouncement(''); }
  }, [open]);

  // A selection never survives a ticket change, even back to the same ticket.
  useEffect(() => {
    setSelected(null);
    setFamily(null);
    setAnnouncement('');
  }, [ticketId]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const isHome = viewTicketId === ticketId;
    setState({ kind: 'loading' });
    void (async () => {
      try {
        const r = await fetchWithAuth(`/tickets/${viewTicketId}/assist-conversation`);
        if (cancelled) return;
        if (r.status === 404) {
          if (isHome) setFamily(null);
          setState({ kind: 'unavailable' });
          return;
        }
        if (!r.ok) { if (isHome) setFamily(null); setState({ kind: 'error' }); return; }
        const body = await r.json() as {
          messages?: unknown; truncated?: unknown; shortened?: unknown; source?: unknown; related?: unknown;
        };
        if (cancelled) return;
        if (!Array.isArray(body.messages)) { if (isHome) setFamily(null); setState({ kind: 'error' }); return; }
        if (isHome) setFamily({ homeTicketId: ticketId, related: parseRelated(body.related) });
        setState({
          kind: 'ready',
          messages: body.messages as AssistConversationMessage[],
          truncated: body.truncated === true,
          shortened: body.shortened === true,
          source: parseSource(body.source),
        });
      } catch {
        if (cancelled) return;
        if (isHome) setFamily(null);
        setState({ kind: 'error' });
      }
    })();
    return () => { cancelled = true; };
  }, [open, ticketId, viewTicketId, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  const ticketLabel = (entry: RelatedAssistConversation) => (entry.ticketNumber
    ? t('ticketFocus.requester.assist.conversation.relatedTicket', { number: entry.ticketNumber })
    : t('ticketFocus.requester.assist.conversation.relatedTicketUnknown'));

  const switchTo = (entry: RelatedAssistConversation | null) => {
    setSelected(entry ? { homeTicketId: ticketId, entry } : null);
    setAnnouncement(entry
      ? (entry.ticketNumber
        ? t('ticketFocus.requester.assist.conversation.showingRelated', { number: entry.ticketNumber })
        : t('ticketFocus.requester.assist.conversation.showingRelatedUnknown'))
      : t('ticketFocus.requester.assist.conversation.showingHome'));
    // The row clicked may be the Back control, which goes away: put the reader
    // back at the top of the drawer either way.
    headingRef.current?.focus();
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={t('ticketFocus.requester.assist.conversation.title')}
      width="max-w-xl"
      dataTestId="ticket-assist-conversation"
      headingRef={headingRef}
    >
      <p className="sr-only" role="status" aria-live="polite" data-testid="ticket-assist-conversation-announce">
        {announcement}
      </p>
      {state.kind === 'ready' && state.source && (
        <p className="border-b px-5 py-2 text-xs text-muted-foreground" data-testid="ticket-assist-conversation-source">
          {state.source.ticketNumber ? (
            <Trans
              i18nKey="ticketFocus.requester.assist.conversation.fromTicket"
              t={t}
              values={{ number: state.source.ticketNumber }}
              components={{
                link: <EntityLink kind="ticket" id={state.source.ticketId} name={state.source.ticketNumber} />,
              }}
            />
          ) : t('ticketFocus.requester.assist.conversation.fromTicketUnknown')}
        </p>
      )}
      <p className="border-b px-5 py-2 text-xs text-muted-foreground" data-testid="ticket-assist-conversation-provenance">
        {t('ticketFocus.requester.assist.conversation.provenance')}
      </p>
      <p className="-mt-px border-b px-5 pb-2 text-xs text-muted-foreground" data-testid="ticket-assist-conversation-scope">
        {t('ticketFocus.requester.assist.conversation.scope')}
      </p>
      {related.length > 0 && (
        <section
          className="max-h-48 overflow-y-auto border-b px-5 py-2"
          aria-labelledby={relatedHeadingId}
          data-testid="ticket-assist-conversation-related"
        >
          <h3 id={relatedHeadingId} className="mb-1 text-xs font-medium text-muted-foreground">
            {t('ticketFocus.requester.assist.conversation.relatedHeading')}
          </h3>
          {current && (
            <button
              type="button"
              onClick={() => switchTo(null)}
              className="mb-1 text-xs font-medium text-primary hover:underline"
              data-testid="ticket-assist-conversation-back"
            >
              {t('ticketFocus.requester.assist.conversation.back')}
            </button>
          )}
          <ul className="space-y-0.5">
            {related.map((entry) => {
              const isCurrent = current?.requestId === entry.requestId;
              return (
                <li key={`${entry.requestId}-${entry.ticketId}`}>
                  <button
                    type="button"
                    onClick={() => switchTo(entry)}
                    aria-current={isCurrent ? 'true' : undefined}
                    className={`w-full rounded-md px-2 py-1 text-left text-xs hover:bg-muted ${isCurrent ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground'}`}
                    data-testid="ticket-assist-conversation-related-row"
                  >
                    {ticketLabel(entry)} · <time dateTime={entry.startedAt}>{formatDateTime(entry.startedAt)}</time>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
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
