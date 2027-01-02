import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ENDPOINT_CHAT_LIMITS, endpointChatBodyIssues } from '@breeze/shared';
import { showToast } from '@/components/shared/Toast';
import { ActionError } from '@/lib/runAction';
import { useHashState } from '@/lib/useHashState';
import { endpointMessageIssueKey } from '@/lib/endpointMessages';
import {
  closeConversation,
  createConversationPoller,
  getConversation,
  isLiveStatus,
  latestMessageStamp,
  listConversations,
  mergeMessages,
  sendChatMessage,
  type ChatConversation,
  type ChatMessage,
  type ChatSnapshot,
} from '@/lib/endpointChat';
import { randomUuid } from '@/lib/randomUuid';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { usePermissions } from '@/lib/permissions';
import { useDeviceTimezone } from '../devices/deviceTimezone';

type Props = { deviceId: string; orgId?: string };

export default function EarlierChats({ deviceId, orgId }: Props) {
  const { can } = usePermissions();
  if (!ENABLE_ENDPOINT_MESSAGING || !can('endpoint_messages', 'read')) return null;
  return <ChatHistory key={`${deviceId}:${orgId}`} deviceId={deviceId} orgId={orgId} />;
}

function ChatHistory({ deviceId, orgId }: Props) {
  const { t } = useTranslation('tickets');
  const timeZone = useDeviceTimezone();
  const [selectedId, setSelectedId] = useHashState<string | undefined>(undefined, hash =>
    parseHashGrammar(hash, ['tickets']).params.chat?.[0],
  );
  const [rows, setRows] = useState<ChatConversation[]>([]);
  const conversations = useMemo(() => rows.filter(c => c.hasText === true)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)), [rows]);

  useEffect(() => {
    let cancelled = false;
    listConversations(deviceId, orgId).then(rows => {
      if (!cancelled) setRows(rows);
    }).catch(() => {
      if (!cancelled) console.warn('Could not load earlier chats');
    });
    return () => { cancelled = true; };
  }, [deviceId]);

  const select = useCallback((id: string | null) => {
    const hash = writeHashKeys(window.location.hash, { chat: id ? [id] : null }, ['tickets']);
    window.history.replaceState(window.history.state, '', hash);
    setSelectedId(id ?? undefined);
  }, [setSelectedId]);

  const back = useCallback((current?: ChatConversation) => {
    if (current) {
      setRows(prev => prev.map(c => c.id === current.id ? { ...c, status: current.status } : c));
    }
    select(null);
  }, [select]);

  if (!conversations.length) return null;
  // The list is paged. An older bookmark may still have a transcript,
  // but never fetch a row the server explicitly excluded from history.
  const listed = rows.find(c => c.id === selectedId);
  const openId = listed && !listed.hasText ? undefined : selectedId;
  return (
    <section className="space-y-2 border-t p-4">
      <h3 className="text-sm font-semibold">{t('deviceTicketsTab.earlierChats.title')}</h3>
      {openId ? (
        <Transcript key={openId} selectedId={openId} deviceId={deviceId} orgId={orgId} onBack={back} />
      ) : (
        <>
          <p className="text-sm text-muted-foreground">{t('deviceTicketsTab.earlierChats.readOnly')}</p>
          <ul className="divide-y rounded-md border">
            {conversations.map(c => (
              <li key={c.id}>
                <button
                  type="button"
                  data-testid={`chat-conversation-${c.id}`}
                  onClick={() => select(c.id)}
                  className="flex w-full flex-wrap items-center gap-3 px-3 py-2 text-left text-sm hover:bg-muted"
                >
                  <time dateTime={c.createdAt}>{formatDateTime(c.createdAt, { timeZone })}</time>
                  {c.openedBy && <span>{c.openedBy.name}</span>}
                  <span className="ml-auto text-xs text-muted-foreground">
                    {isLiveStatus(c.status)
                      ? t(/* i18n-dynamic */ `devices:endpointChat.statusShort.${c.status}`)
                      : t('deviceTicketsTab.earlierChats.ended')}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

const KNOWN_ERRORS = new Set([
  'chat_requires_assist',
  'agent_unsupported',
  'device_offline',
  'platform_unsupported',
  'conversation_active',
  'rate_limited',
  'open_timeout',
  'chat_window_failed',
  'conversation_not_open',
  'feature_disabled',
  'no_permission',
  'device_not_found',
]);

function newId(): string {
  return randomUuid();
}

function bodyIssueKeys(body: string): string[] {
  return [...new Set(endpointChatBodyIssues(body).map(endpointMessageIssueKey))];
}

function Transcript({ selectedId, deviceId, orgId, onBack }: Props & {
  selectedId: string;
  onBack: (current?: ChatConversation) => void;
}) {
  const { t } = useTranslation('devices');
  const { can } = usePermissions();
  const [retired, setRetired] = useState(false);
  const [loaded, setLoaded] = useState<ChatSnapshot | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [ending, setEnding] = useState(false);
  const [closeNotice, setCloseNotice] = useState(false);
  // 'paused' = a poll failed and will be retried; 'gone' = 403/404, polling stopped for good.
  const [pollState, setPollState] = useState<'ok' | 'paused' | 'gone'>('ok');

  // One id per compose: a retry of the same content replays instead of duplicating.
  const messageIdRef = useRef<string | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  messagesRef.current = loaded?.messages ?? [];

  const errorText = useCallback(
    (code: string, fallbackKey: string) =>
      KNOWN_ERRORS.has(code)
        ? // i18n-dynamic: code is a closed set (KNOWN_ERRORS) of API error tokens
          t(/* i18n-dynamic */ `endpointChat.errors.${code}`)
        : t(/* i18n-dynamic */ fallbackKey),
    [t],
  );

  useEffect(() => {
    let cancelled = false;
    getConversation(selectedId, undefined, orgId)
      .then(snap => {
        if (cancelled) return;
        const c = snap.conversation;
        if (c.id !== selectedId || c.deviceId !== deviceId || (orgId && c.orgId !== orgId)) {
          onBack();
          return;
        }
        setLoaded(snap);
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      });
    return () => { cancelled = true; };
  }, [selectedId, deviceId, orgId, onBack]);

  // Poll while the conversation is live; the poller itself honours tab visibility.
  const loadedId = loaded?.conversation.id;
  const live = loaded ? isLiveStatus(loaded.conversation.status) : false;
  useEffect(() => {
    if (!loadedId || !live) return;
    const newest = latestMessageStamp(messagesRef.current);
    setPollState('ok');
    const poller = createConversationPoller({
      conversationId: loadedId,
      initialStatus: 'open',
      initialSince: newest,
      fetchConversation: (id, since) => getConversation(id, since, orgId),
      onError: (_err, terminal) => setPollState(terminal ? 'gone' : 'paused'),
      onUpdate: (snap) => {
        setPollState('ok');
        setLoaded((prev) =>
          prev && prev.conversation.id === snap.conversation.id
            ? { conversation: snap.conversation, messages: mergeMessages(prev.messages, snap.messages) }
            : prev,
        );
      },
    });
    poller.start();
    return () => poller.stop();
  }, [loadedId, live, orgId]);

  const bodyIssues = useMemo(() => bodyIssueKeys(body), [body]);

  const footer = (
    <p className="text-xs text-muted-foreground">{t('endpointChat.footer')}</p>
  );

  const handleActionFailure = (err: unknown, onCode?: (code: string) => void) => {
    if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
    if (err instanceof ActionError) {
      const obj = (err.body ?? {}) as { error?: unknown };
      const code = err.code ?? (typeof obj.error === 'string' ? obj.error : 'generic');
      if (code === 'chat_retired') setRetired(true);
      else onCode?.(code);
      return; // ActionError already toasted (unless suppressed for inline display)
    }
    showToast({ type: 'error', message: t('endpointChat.errors.generic') });
  };

  const send = async () => {
    const trimmed = body.trim();
    const current = loaded?.conversation;
    if (!current || !trimmed || bodyIssues.length > 0 || sending) return;
    if (!messageIdRef.current) messageIdRef.current = newId();
    setSending(true);
    setSendError(null);
    try {
      const res = await sendChatMessage(
        current.id,
        { messageId: messageIdRef.current, body: trimmed },
        {
          errorFallback: t('endpointChat.errors.send_failed'),
          // every failure is rendered inline below, so runAction must not toast it too
          suppressErrorToast: () => true,
        },
        orgId,
      );
      messageIdRef.current = null;
      setBody('');
      setLoaded((prev) =>
        prev && prev.conversation.id === current.id
          ? { ...prev, messages: mergeMessages(prev.messages, [res.message]) }
          : prev,
      );
    } catch (err) {
      handleActionFailure(err, (code) => {
        setSendError(code);
        // The conversation ended or the device dropped: re-read so the panel shows the truth.
        if (code === 'conversation_not_open') {
          getConversation(current.id, undefined, orgId)
            .then((snap) => setLoaded({ conversation: snap.conversation, messages: mergeMessages(messagesRef.current, snap.messages) }))
            .catch(() => undefined);
        }
      });
    } finally {
      setSending(false);
    }
  };

  const end = async () => {
    const current = loaded?.conversation;
    if (!current || ending) return;
    setEnding(true);
    setCloseNotice(false);
    try {
      const res = await closeConversation(current.id, {
        errorFallback: t('endpointChat.errors.close_failed'),
        suppressErrorToast: (_, code, data) =>
          (code ?? (data as { error?: string } | undefined)?.error) === 'chat_retired',
      }, orgId);
      setLoaded((prev) => (prev && prev.conversation.id === current.id ? { ...prev, conversation: res.conversation } : prev));
      setCloseNotice(res.agentNotified === false);
    } catch (err) {
      handleActionFailure(err);
    } finally {
      setEnding(false);
    }
  };

  const statusLine = (c: ChatConversation): string => {
    if (c.status === 'failed') {
      return errorText(c.errorCode ?? 'generic', 'endpointChat.errors.generic');
    }
    // i18n-dynamic: status is a closed union
    return t(/* i18n-dynamic */ `endpointChat.status.${c.status}`);
  };

  const counter = (value: string, testId: string) => (
    <span data-testid={testId} className="text-xs text-muted-foreground">
      {value.length} / {ENDPOINT_CHAT_LIMITS.bodyMax}
    </span>
  );

  const issueList = (keys: string[], testId: string) =>
    keys.length > 0 ? (
      <ul data-testid={testId} className="list-disc pl-5 text-xs text-destructive">
        {keys.map((key) => (
          // i18n-dynamic: key is a closed union from endpointMessageIssueKey
          <li key={key}>{t(/* i18n-dynamic */ `endpointMessages.issues.${key}`)}</li>
        ))}
      </ul>
    ) : null;

  const current = loaded?.conversation;
  const readOnly = t('tickets:deviceTicketsTab.earlierChats.readOnly');
  const disabled = retired || sending || ending;
  const showComposer = live && pollState !== 'gone' && can('endpoint_messages', 'send');
  return (
    <div className="space-y-4 rounded-lg border bg-card p-4">
      {!showComposer && <p className="text-sm text-muted-foreground">{readOnly}</p>}
      <button
        type="button"
        data-testid="chat-back"
        onClick={() => onBack(current)}
        className="text-sm text-primary hover:underline"
      >
        {t('endpointChat.back')}
      </button>
      {loadFailed && <p className="text-sm text-destructive">{t('endpointChat.loadFailed')}</p>}
      {!current && !loadFailed && <p className="text-sm text-muted-foreground">{t('endpointChat.loading')}</p>}
      {current && pollState === 'gone' && (
        <p data-testid="chat-unavailable" className="text-sm text-destructive">
          {t('endpointChat.unavailable')}
        </p>
      )}
      {current && pollState !== 'gone' && (
        <>
          <div className="flex items-center justify-between gap-3">
            <p data-testid="chat-status" data-status={current.status} className="text-sm font-medium">
              {statusLine(current)}
            </p>
            {showComposer && (
              <button
                type="button"
                data-testid="chat-end"
                disabled={disabled}
                onClick={() => void end()}
                className="h-9 rounded-md border px-3 text-sm hover:bg-muted disabled:opacity-50"
              >
                {ending ? t('endpointChat.ending') : t('endpointChat.endChat')}
              </button>
            )}
          </div>
          {pollState === 'paused' && (
            <p data-testid="chat-updates-paused" role="status" className="text-xs text-warning-ink">
              {t('endpointChat.updatesPaused')}
            </p>
          )}
          {closeNotice && (
            <p data-testid="chat-close-notice" role="status" className="text-xs text-muted-foreground">
              {t('endpointChat.closeNotAnnounced')}
            </p>
          )}
          <ul data-testid="chat-transcript" className="space-y-2" aria-live="polite">
            {loaded!.messages.map((m) => {
              const fromUser = m.direction === 'from_user';
              return (
                <li
                  key={m.id}
                  data-testid={`chat-message-${m.id}`}
                  data-direction={m.direction}
                  className={`max-w-[85%] rounded-lg border px-3 py-2 text-sm ${
                    fromUser ? 'mr-auto bg-muted' : 'ml-auto bg-primary/10'
                  }`}
                >
                  <p className="mb-1 text-xs font-medium text-muted-foreground">
                    {fromUser
                      ? t('endpointChat.fromUser', { name: m.senderUsername ?? t('endpointChat.user') })
                      : (m.senderName ?? t('endpointChat.technician'))}
                  </p>
                  <p className="whitespace-pre-wrap break-words">{m.body}</p>
                  {!fromUser && m.errorCode && (
                    <p data-testid={`chat-undelivered-${m.id}`} className="mt-1 text-xs text-destructive">
                      {t('endpointChat.undelivered')}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
          {showComposer && (
            <div className="space-y-2">
              <label className="block text-sm font-medium" htmlFor="chat-message-body">
                {t('endpointChat.messageLabel')}
              </label>
              <textarea
                id="chat-message-body"
                data-testid="chat-message-body"
                disabled={disabled}
                rows={3}
                value={body}
                maxLength={ENDPOINT_CHAT_LIMITS.bodyMax}
                onChange={(e) => {
                  messageIdRef.current = null;
                  setSendError(null);
                  setBody(e.target.value);
                }}
                className="w-full rounded-md border bg-background px-3 py-2 text-sm"
              />
              <div className="flex items-center justify-between">
                {counter(body, 'chat-message-counter')}
                <button
                  type="button"
                  data-testid="chat-message-send"
                  disabled={disabled || !body.trim() || bodyIssues.length > 0}
                  onClick={() => void send()}
                  className="h-9 rounded-md bg-primary px-4 text-sm text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                >
                  {sending ? t('endpointChat.sending') : t('endpointChat.send')}
                </button>
              </div>
              {issueList(bodyIssues, 'chat-message-issues')}
              {retired && <p role="status" data-testid="chat-message-error" className="text-sm">{readOnly}</p>}
              {!retired && sendError && (
                <p data-testid="chat-message-error" className="text-xs text-destructive">
                  {errorText(sendError, 'endpointChat.errors.send_failed')}
                </p>
              )}
              {footer}
            </div>
          )}
        </>
      )}
    </div>
  );
}
