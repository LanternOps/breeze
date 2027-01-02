import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { useDockStore } from '@/stores/dockStore';
import { useTicketSessionStore, type CarriedTicket } from '@/stores/ticketSessionStore';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EntityLink } from '../shared/EntityLink';
import TicketComposer from './TicketComposer';
import TicketConversation from './TicketConversation';

const action = 'rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50';
const row = 'flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-sm';

export default function TicketReplyTool() {
  const carried = useTicketSessionStore(s => s.carried);
  const pageTicketId = useTicketSessionStore(s => s.pageTicketId);
  const previousPage = useRef(pageTicketId);
  useEffect(() => {
    const lastPage = previousPage.current;
    previousPage.current = pageTicketId;
    if (!carried || pageTicketId === carried.ticketId) return;
    // A restored session has no thread. The workbench reads into its own state,
    // so even a cached thread may be stale when the page hands it back.
    const { thread, refresh } = useTicketSessionStore.getState();
    if (lastPage === carried.ticketId || (!thread.ticket && !thread.loading && !thread.error)) {
      void refresh();
    }
  }, [carried, pageTicketId]);

  if (!carried || pageTicketId === carried.ticketId) return null;
  return <Reply key={carried.ticketId} carried={carried} />;
}

function Reply({ carried }: { carried: CarriedTicket }) {
  const { t } = useTranslation('tickets');
  const { can } = usePermissions();
  const { ticketId: id, number, subject, deviceId, deviceHostname, osAccount } = carried;
  const { thread, claimed, live, leave, putAway, refresh, send, upload } = useTicketSessionStore();
  const { ticket, error, notice } = thread;
  const [closing, setClosing] = useState(false);
  const joined = claimed === id;
  useEffect(() => {
    if (!joined) setClosing(false);
  }, [joined]);
  const end = live.ticketId === id ? live.end : null;
  const survivor = ticket?.mergedIntoTicketId || ticket?.continuedAs?.ticketId;
  const survivorNumber = ticket?.continuedAs?.ticketId === survivor ? ticket?.continuedAs?.ticketNumber : null;

  function terminalMessage() {
    if (end === 'ticket_closed' || end === 'ticket_merged' || end === 'ticket_continued') {
      return t(/* i18n-dynamic */ `ticketWorkbench.assistLive.ended.${end}`);
    }
    if (ticket?.mergedIntoTicketId) return t('ticketReply.merged');
    if (ticket?.continuedAs?.ticketId) return t('ticketReply.continued');
    if (ticket?.status === 'closed') return t('ticketReply.closed');
    return null;
  }
  const ended = terminalMessage();

  // A conversation opens on its newest message and follows new ones, unless
  // the technician scrolled up to read earlier ones.
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const commentCount = ticket?.comments?.length ?? 0;
  // A hidden slot has no layout: pin again when the dock shows this tool.
  const shown = useDockStore(s => s.active === 'ticketReply');
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [commentCount, !!ticket, shown]);
  const onThreadScroll = () => {
    const el = scroller.current;
    if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto text-sm">
      <div className="flex items-start justify-between gap-2 border-b px-4 py-3">
        <div className="min-w-0">
          <EntityLink kind="ticket" id={id} name={`#${number} ${subject}`} className="font-semibold" />
          {/* Org · device · OS account Name: the dots part the items and the
              name stands apart from its label (#14084). */}
          <div className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            {[
              ticket?.orgName && <span key="org">{ticket.orgName}</span>,
              deviceId ? (
                <EntityLink key="device" kind="device" id={can('devices', 'read') ? deviceId : ''} name={deviceHostname || deviceId} tone="muted" className="font-mono" />
              ) : deviceHostname && <span key="device" className="font-mono">{deviceHostname}</span>,
              osAccount && (
                <span key="account" data-testid="ticket-reply-os-account">
                  {t('ticketReply.osAccount')} <span className="font-medium text-foreground">{osAccount}</span>
                </span>
              ),
            ].filter(Boolean).flatMap((item, i) => i === 0 ? [item] : [<span key={`dot-${i}`} aria-hidden="true">·</span>, item])}
          </div>
        </div>
        <button
          type="button" data-testid="ticket-reply-close" aria-label={t('common:actions.close')}
          className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          onClick={() => joined ? setClosing(true) : void putAway()}
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      {joined && (
        <ConfirmDialog
          open={closing} variant="warning" title={t('ticketReply.closeLive')} message={null}
          confirmLabel={t('ticketWorkbench.assistLive.leave')} onClose={() => setClosing(false)}
          onConfirm={() => void putAway()}
        />
      )}
      {claimed && !joined && (
        <div className={row} data-testid="ticket-reply-still-live">
          <span>
            <Trans ns="tickets" i18nKey="ticketReply.stillLive" components={{
              ticket: <EntityLink kind="ticket" id={claimed} name={t('ticketReply.otherTicket')} />,
            }} />
          </span>
          <button type="button" className={action} onClick={() => void leave()}>{t('ticketReply.leaveThere')}</button>
        </div>
      )}
      {error === 'no_permission' ? (
        <div className={row} data-testid="ticket-reply-no-permission">
          {t('ticketReply.noPermission')}
          <button type="button" className={action} onClick={() => void putAway()}>{t('ticketReply.putAway')}</button>
        </div>
      ) : error === 'load' ? (
        <div className={row} role="alert">
          {t('ticketReply.loadFailed')}
          <button type="button" className={action} data-testid="ticket-reply-retry" onClick={() => void refresh()}>
            {t('common:actions.retry')}
          </button>
        </div>
      ) : !ticket && (
        <div className="p-4 text-muted-foreground" data-testid="ticket-reply-loading">{t('common:states.loading')}</div>
      )}
      {ended ? (
        <div className={row} role="status" data-testid="ticket-reply-ended">
          {ended}
          {survivor && <EntityLink kind="ticket" id={survivor} name={survivorNumber ? `#${survivorNumber}` : t('ticketReply.newTicket')} />}
        </div>
      ) : (ticket?.assist || joined || end) && <LiveLine id={id} canJoin={!!ticket?.assist} />}
      {ticket && (
        <>
          <div ref={scroller} onScroll={onThreadScroll} data-testid="ticket-reply-thread" className="min-h-24 flex-1 overflow-y-auto break-words">
            <TicketConversation
              compact
              // The dock's ended line already links to the continuation.
              ticket={ticket.continuedAs ? { ...ticket, continuedAs: null } : ticket}
              merged={!!ticket.mergedIntoTicketId} mergedFromNumbers={{}} canWrite={false}
              canManageAnyComment={false} onSaveDescription={() => {}}
            />
          </div>
          {!ended && (
            <>
              {notice && <p role="status" className="px-4 py-2 text-xs">{t(/* i18n-dynamic */ notice)}</p>}
              <TicketComposer
                compact draftKey={id} requesterName={ticket.assist?.ownerDisplayName?.trim() || ticket.submitterName} requesterEmail={ticket.submitterEmail}
                replyChannel={ticket.assist ? 'assist' : ticket.submitterEmail ? 'email' : null}
                onSend={(content, isPublic) => send(id, content, isPublic)}
                onUploadAttachment={file => upload(id, file)}
              />
            </>
          )}
        </>
      )}
      <div className="mt-auto flex items-center justify-between gap-2 border-t px-4 py-2">
        {ticket?.assist && <span className="text-xs text-muted-foreground">{t('ticketReply.viaAssist')}</span>}
        <button type="button" className="ml-auto font-medium text-primary-ink hover:underline"
          data-testid="ticket-reply-open-ticket" onClick={() => void navigateTo('/tickets/' + encodeURIComponent(id))}>
          {t('ticketReply.open')}
        </button>
      </div>
    </div>
  );
}

function LiveLine({ id, canJoin }: { id: string; canJoin: boolean }) {
  const { t } = useTranslation('tickets');
  const { claimed, live, join, leave } = useTicketSessionStore();
  const [confirming, setConfirming] = useState(false);
  const current = live.ticketId === id ? live : null;
  const name = current?.holderName || t('ticketWorkbench.assistLive.anotherTechnician');
  const other = current?.elsewhere;
  useEffect(() => {
    if (current?.phase !== 'held') setConfirming(false);
  }, [current?.phase]);

  function controls() {
    if (claimed === id) return (
      <>
        <span className="font-medium text-success-ink">● {t('ticketReply.live')}</span>
        <button type="button" className={action} onClick={() => void leave()}>{t('ticketWorkbench.assistLive.leave')}</button>
      </>
    );
    if (current?.phase === 'joining') return (
      <button type="button" className={action} disabled>{t('ticketWorkbench.assistLive.joining')}</button>
    );
    if (current?.phase === 'held') return (
      <>
        <span>{t('ticketWorkbench.assistLive.held', { name })}</span>
        <button type="button" className={action} onClick={() => setConfirming(true)}>{t('ticketWorkbench.assistLive.takeOver')}</button>
        <ConfirmDialog
          open={confirming} variant="warning" title={t('ticketWorkbench.assistLive.takeOver')}
          message={`${t('ticketWorkbench.assistLive.confirmTakeOver', { name })} ${t('ticketReply.notifyHolder')}`}
          confirmLabel={t('ticketWorkbench.assistLive.takeOver')}
          onClose={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void join(id, { takeover: true });
          }}
        />
      </>
    );
    if (current?.phase === 'elsewhere') return (
      <>
        {other ? (
          <EntityLink kind="ticket" id={other.id} name={t('ticketWorkbench.assistLive.elsewhere', { number: other.number })} />
        ) : <span>{t('ticketWorkbench.assistLive.elsewhereUnknown')}</span>}
        <button type="button" className={action} onClick={() => void join(id, { switchTicket: true })}>
          {t('ticketWorkbench.assistLive.switchHere')}
        </button>
      </>
    );
    return (
      <>
        {current?.end && <span>{t(/* i18n-dynamic */ `ticketWorkbench.assistLive.ended.${current.end}`, { name })}</span>}
        {canJoin && (
          <button type="button" className={action} onClick={() => void join(id)}>
            {current?.end === 'connection' ? t('devices:startChat.retryJoin') : t('ticketWorkbench.assistLive.join')}
          </button>
        )}
      </>
    );
  }

  return <div className={row} data-testid="ticket-reply-live">{controls()}</div>;
}
