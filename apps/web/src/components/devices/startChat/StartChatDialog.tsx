import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AssistRecipient, AssistStartRefusal } from '@breeze/shared';
import SendMessageDialog from '@/components/endpointMessages/SendMessageDialog';
import { useDiscardGuard } from '@/components/settings/useDiscardGuard';
import { Dialog } from '@/components/shared/Dialog';
import { EmptyState } from '@/components/shared/EmptyState';
import { EntityLink, entityHref } from '@/components/shared/EntityLink';
import { showToast } from '@/components/shared/Toast';
import { useOpensRecords } from '@/hooks/useOpensRecords';
import { getAssistRecipients, startAssistRequest } from '@/lib/assistRecipients';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { formatNumber } from '@/lib/i18n/format';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { randomUuid } from '@/lib/randomUuid';
import { ActionError, handleActionError } from '@/lib/runAction';
import { useTicketSessionStore } from '@/stores/ticketSessionStore';

export type StartChatDevice = {
  id: string;
  /** What the dialog calls the device: its display name, else its hostname. */
  name: string;
  /** The ticket reply dock names the device by hostname wherever the chat came from (#14316). */
  hostname: string;
  status: string;
  orgId: string;
  orgName: string;
  siteId: string | null;
  siteName: string | null;
};

type Props = { open: boolean; onClose: () => void; device: StartChatDevice };
type Accounts =
  | { state: 'loading' | 'error' }
  | { state: 'empty' | 'no-permission'; reason: AssistStartRefusal }
  | { state: 'ready'; recipients: AssistRecipient[] };

const secondary = 'h-10 rounded-md border px-4 text-sm hover:bg-muted disabled:opacity-50';
const field = 'mt-1 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring';
const messageLimit = 10_000;
const subjectLimit = 120;

function firstLine(message: string) {
  return message.trim().split('\n', 1)[0].trim().slice(0, subjectLimit);
}

/** Hosts keep this mounted with open=false so Send message can outlive Start chat. */
export function StartChatDialog({ open, onClose, device }: Props) {
  // Keep the fallback alive after the host closes Start chat. Each compose
  // mounts with a fresh draft and nonce, including when switching devices.
  const [messageDevice, setMessageDevice] = useState<string | null>(null);
  if (messageDevice) return (
    <SendMessageDialog open onClose={() => setMessageDevice(null)} targets={{ deviceIds: [messageDevice] }} />
  );
  return open ? (
    <Compose key={device.id} device={device} onClose={onClose} onMessage={() => {
      setMessageDevice(device.id);
      onClose();
    }} />
  ) : null;
}

export default StartChatDialog;

function Compose({ device, onClose, onMessage }: Omit<Props, 'open'> & { onMessage: () => void }) {
  const { t } = useTranslation('devices');
  const { can } = usePermissions();
  const opens = useOpensRecords();
  const heading = useId();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const [clientNonce, setClientNonce] = useState(randomUuid);
  const [accounts, setAccounts] = useState<Accounts>({ state: 'loading' });
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState<'recipient_changed' | 'nonce_conflict'>();
  const [selected, setSelected] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [manualSubject, setManualSubject] = useState<string>();
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<AssistStartRefusal>();

  useEffect(() => {
    let active = true;
    getAssistRecipients(device.id).then(({ available, reason, recipients }) => {
      if (!active) return;
      if (!available || !recipients.length) {
        setAccounts({
          state: reason === 'no_permission' ? 'no-permission' : 'empty',
          reason: reason ?? 'no_recipient',
        });
        return;
      }
      const sorted = [...recipients].sort((a, b) => Number(!!b.signedInNow) - Number(!!a.signedInNow));
      setSelected(sorted.length === 1 ? sorted[0].ref : null);
      setAccounts({ state: 'ready', recipients: sorted });
    }).catch(err => {
      if (!active) return;
      setAccounts(err instanceof ActionError && (err.status === 403 || err.status === 404)
        ? { state: 'no-permission', reason: 'no_permission' }
        : { state: 'error' });
    });
    return () => { active = false; };
  }, [device.id, reload]);

  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: message.trim() !== '' || (manualSubject ?? '').trim() !== '',
    busy: sending,
    onClose,
  });

  function retry() {
    setSelected(null);
    setAccounts({ state: 'loading' });
    setReload(n => n + 1);
  }

  const chosen = accounts.state === 'ready' ? accounts.recipients.find(r => r.ref === selected) : undefined;
  const subject = manualSubject ?? firstLine(message);
  const tooLong = message.length > messageLimit;
  const disabled = sending || !chosen || !message.trim() || tooLong || subject.length > subjectLimit;

  async function send() {
    if (disabled || !chosen) return;
    setSending(true);
    setRefusal(undefined);
    let response;
    try {
      response = await startAssistRequest(device.id, {
        recipientRef: chosen.ref, message, subject, clientNonce,
      });
    } catch (err) {
      handleActionError(err, t('endpointMessages.errors.send_failed'));
      return;
    } finally {
      if (mounted.current) setSending(false);
    }

    // The host can change device while the request is in flight.
    if (!response.ok) {
      if (!mounted.current) return;
      if (response.reason === 'recipient_changed' || response.reason === 'nonce_conflict') {
        setNotice(response.reason);
        if (response.reason === 'nonce_conflict') setClientNonce(randomUuid());
        retry();
      } else {
        setRefusal(response.reason);
      }
      return;
    }

    const { ticketId, ticketNumber: number } = response.result;
    if (mounted.current) onClose();
    try {
      showToast({
        type: 'success', message: t('devices:startChat.created', { number }),
        action: { label: t('devices:startChat.openTicket'), onClick: () => void navigateTo(entityHref('ticket', ticketId)) },
      });
    } catch {
      console.warn('Could not show the ticket confirmation');
    }
    try {
      useTicketSessionStore.getState().carry({
        ticketId, orgId: device.orgId, number, subject: subject.trim() || firstLine(message),
        deviceId: device.id, deviceHostname: device.hostname, osAccount: chosen.displayName,
      }, { open: true, joinLive: true });
    } catch {
      console.warn('Could not open the ticket reply dock');
    }
  }

  function reasonText(reason: AssistStartRefusal) {
    // A newer server can send a reason this build has no sentence for.
    return reason === 'recipient_changed' ? t('startChat.accountsChanged')
      : t(/* i18n-dynamic */ `startChat.reasons.${reason}`, { defaultValue: t('startChat.unavailable') });
  }

  function stateContent() {
    switch (accounts.state) {
      case 'loading':
        return <div role="status" className="animate-pulse rounded-md bg-muted p-3">{t('common:states.loading')}</div>;
      case 'error':
        return (
          <div role="alert" className="space-y-3">
            <p>{t('startChat.loadFailed')}</p>
            <button type="button" className={secondary} onClick={retry}>{t('startChat.retry')}</button>
          </div>
        );
      case 'no-permission':
      case 'empty':
        if (accounts.reason !== 'no_recipient') return <p role="alert">{reasonText(accounts.reason)}</p>;
        return (
          <EmptyState size="sm" variant="plain" title={t('startChat.noAccount')}
            action={
              <a data-testid="start-chat-create-ticket" className="underline underline-offset-4"
                href={`/tickets/new#orgId=${encodeURIComponent(device.orgId)}&deviceId=${encodeURIComponent(device.id)}`}>{t('startChat.createTicket')}</a>
            }
            secondary={ENABLE_ENDPOINT_MESSAGING && can('endpoint_messages', 'send') && (
              <button type="button" className={secondary} data-testid="start-chat-send-message" onClick={onMessage}>
                {t('startChat.sendMessage')}
              </button>
            )}
          />
        );
    }
  }

  return (
    <>
    <Dialog open title={t('startChat.title')} labelledBy={heading} onClose={requestClose}>
      <div data-testid="start-chat-dialog" className="max-h-[90vh] space-y-4 overflow-y-auto p-6 text-sm">
        <header>
          <h2 id={heading} className="text-base font-semibold">{t('startChat.title')}</h2>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <EntityLink kind="org" id={opens.org ? device.orgId : ''} name={device.orgName} tone="muted" />
            {device.siteId && device.siteName && <>
              <span aria-hidden>/</span>
              <EntityLink kind="site" id={opens.site ? device.siteId : ''} name={device.siteName} tone="muted" />
            </>}
            <span aria-hidden>/</span>
            <EntityLink kind="device" id={can('devices', 'read') ? device.id : ''} name={device.name} />
          </div>
        </header>
        {notice === 'recipient_changed' && <p role="status" data-testid="start-chat-accounts-changed">{t('startChat.accountsChanged')}</p>}
        {accounts.state !== 'ready' ? (
          <div data-testid="start-chat-state" data-state={accounts.state}>{stateContent()}</div>
        ) : (
          <>
            <fieldset disabled={sending} className="space-y-2">
              <legend className="font-medium">{t('startChat.who')}</legend>
              {accounts.recipients.map(recipient => (
                <div key={recipient.ref}>
                  <label className="flex items-center gap-2">
                    <input type="radio" name={heading} data-testid={`start-chat-recipient-${recipient.ref}`}
                      checked={selected === recipient.ref} onChange={() => setSelected(recipient.ref)} />
                    <span className="break-all">{recipient.displayName}</span>
                    {recipient.signedInNow && device.status === 'online' && <span className="text-xs text-muted-foreground">{t('startChat.signedInNow')}</span>}
                  </label>
                  {chosen === recipient && (recipient as { shared?: unknown }).shared === true && (
                    <p className="pl-6 text-xs text-muted-foreground">{t('startChat.sharedAccount')}</p>
                  )}
                </div>
              ))}
            </fieldset>
            {chosen && chosen.openRequests.length > 0 && (
              <section data-testid="start-chat-open-requests" className="rounded-md border p-3">
                <h3 className="font-medium">{t('startChat.openRequests')}</h3>
                {chosen.openRequests.map(ticket => (
                  <div key={ticket.ticketId} className="mt-1 flex justify-between gap-2">
                    <span className="break-words">{ticket.number} {ticket.subject}</span>
                    <a className="shrink-0 underline underline-offset-4" href={entityHref('ticket', ticket.ticketId)}>
                      {t('startChat.openTicket')}
                    </a>
                  </div>
                ))}
              </section>
            )}
            <label className="block">
              {t('startChat.firstMessage')}
              <textarea data-testid="start-chat-message" className={field + ' py-2'} rows={4} disabled={sending}
                value={message} onChange={e => setMessage(e.target.value)} aria-invalid={tooLong} />
              {tooLong && <span className="text-xs text-destructive">
                {formatNumber(message.length)} / {formatNumber(messageLimit)}
              </span>}
            </label>
            <label className="block">
              {t('startChat.subject')}
              <input data-testid="start-chat-subject" className={field + ' h-10'} disabled={sending}
                value={subject} onChange={e => setManualSubject(e.target.value)} aria-invalid={subject.length > subjectLimit} />
            </label>
            {chosen && (
              <p data-testid="start-chat-explain" className="text-muted-foreground">
                {device.status === 'online'
                  ? t('startChat.explain', { name: chosen.displayName, device: device.name })
                  : t('startChat.explainOffline', { name: chosen.displayName, device: device.name })}
              </p>
            )}
            {refusal && <p role="alert" className="text-destructive" data-testid="start-chat-refusal">{reasonText(refusal)}</p>}
          </>
        )}
        {notice === 'nonce_conflict' && (
          <p role="status" data-testid="start-chat-maybe-sent">{t('startChat.maybeSent')}</p>
        )}
        <footer className="flex justify-end gap-3">
          <button type="button" disabled={sending} className={secondary} onClick={requestClose}>{t('common:actions.cancel')}</button>
          {accounts.state === 'ready' && (
            <button type="button" data-testid="start-chat-send" disabled={disabled} onClick={() => void send()}
              className="h-10 rounded-md bg-primary px-4 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">
              {t('startChat.send')}
            </button>
          )}
        </footer>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
