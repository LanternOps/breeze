import { useCallback, useEffect, useRef, useState } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { handleActionError } from '@/lib/runAction';
import { useIsOrganizationScope } from '../../lib/partnerOnlyFeatures';
import { usePermissions } from '../../lib/permissions';
import { useTicketAction } from './ticketActionContext';
import { REQUESTER_TRUSTED_ORIGINS } from '@breeze/shared';
import { CallerVerificationEntry } from '../callerVerification/CallerVerificationEntry';
import { TicketVerificationBadge } from '../callerVerification/TicketVerificationBadge';
import OffboardPersonLauncher from '../aiOperator/OffboardPersonLauncher';
import OnboardPersonLauncher from '../aiOperator/OnboardPersonLauncher';
import TicketAssistConversation from './TicketAssistConversation';
import type { TicketAssistInfo, TicketDetail } from './ticketConfig';
import { EntityLink } from '../shared/EntityLink';
import { StateRegion } from '../shared/states/StateRegion';
import { contactRequesterValue, useTicketRequesters } from '../../lib/ticketRequesters';
import TicketRequesterOptions, { TicketRequesterFailures } from './TicketRequesterOptions';

// Sentinel for the "type a requester manually" choice in the requester editor.
const MANUAL_REQUESTER = '__manual__';

interface Props {
  ticket: TicketDetail;
  merged: boolean;
  /** tickets:write on a ticket that is not merged: change who asked. */
  canEdit: boolean;
  /** organizations:write: confirm the contact, verify the caller. */
  canWriteOrg: boolean;
  /** Deep-link the caller-verification modal (only where the page does not own the hash). */
  verificationHash?: string;
  callerRevision: number;
  onCallerChanged: () => void;
  onSave: (patch: Record<string, unknown>) => void;
  /** The requester contact was confirmed: the host reloads the ticket. */
  onContactConfirmed: () => void;
}

/** First-strong isolate (U+2068) … pop directional isolate (U+2069): keeps a
 *  right-to-left value from reordering the translated sentence around it. */
function isolate(value: string): string {
  return `\u2068${value}\u2069`;
}

/** The account line for a Breeze Assist request; each missing part has its own wording. */
function assistAccountLine(assist: TicketAssistInfo, t: (key: string, opts?: Record<string, unknown>) => string): string {
  const name = assist.ownerDisplayName?.trim() || null;
  const host = assist.deviceHostname?.trim() || null;
  if (name && host) return t('ticketFocus.requester.assist.account', { name: isolate(name), host: isolate(host) });
  if (name) return t('ticketFocus.requester.assist.accountNoHost', { name: isolate(name) });
  if (host) return t('ticketFocus.requester.assist.accountNoName', { host: isolate(host) });
  return t('ticketFocus.requester.assist.accountUnknown');
}

/** Who asked: name, reply address, caller verification and the person recipes. */
export default function TicketRequesterBlock({ ticket, merged, canEdit, canWriteOrg, verificationHash, callerRevision, onCallerChanged, onSave, onContactConfirmed }: Props) {
  const { t } = useTranslation('tickets');
  const runAction = useTicketAction();
  const { can } = usePermissions();
  // The organization record takes no sign-in of one organization.
  const mayOpenOrg = !useIsOrganizationScope() && can('organizations', 'read');
  const [confirming, setConfirming] = useState(false);
  // Requester editor: organization contacts, portal users and manual entry.
  const [editing, setEditing] = useState(false);
  // Each source can fail independently without preventing manual entry.
  const requesterRead = useTicketRequesters(editing ? ticket.orgId : null);
  const requesters = requesterRead.options;
  const [reqSel, setReqSel] = useState('');
  const [reqName, setReqName] = useState('');
  const [reqEmail, setReqEmail] = useState('');
  const [saveRequesterContact, setSaveRequesterContact] = useState(false);
  // The assistant conversation drawer (#13240 W07). Focus goes back to the
  // link on close even where a click does not focus a button (Safari).
  const [conversationOpen, setConversationOpen] = useState(false);
  const conversationLinkRef = useRef<HTMLButtonElement>(null);
  const conversationWasOpen = useRef(false);
  useEffect(() => {
    if (conversationOpen) conversationWasOpen.current = true;
    else if (conversationWasOpen.current) {
      conversationWasOpen.current = false;
      conversationLinkRef.current?.focus();
    }
  }, [conversationOpen]);

  const initialSelection = ticket.submittedBy ?? (ticket.requesterContactId
    ? contactRequesterValue(ticket.requesterContactId)
    : (ticket.submitterName || ticket.submitterEmail) ? MANUAL_REQUESTER : '');
  const openEditor = useCallback(() => {
    setReqSel(initialSelection);
    setReqName(ticket.submitterName ?? '');
    setReqEmail(ticket.submitterEmail ?? '');
    setSaveRequesterContact(false);
    setEditing(true);
  }, [ticket, initialSelection]);

  const save = useCallback(() => {
    // Opening and saving must not reattribute an unchanged, contact-backed ticket.
    if (!(reqSel === MANUAL_REQUESTER && reqEmail.trim() && saveRequesterContact) &&
      reqSel === initialSelection && (reqSel !== MANUAL_REQUESTER ||
      (reqName.trim() === (ticket.submitterName ?? '') && reqEmail.trim() === (ticket.submitterEmail ?? '')))) {
      setEditing(false);
      return;
    }
    let patch: Record<string, unknown>;
    if (reqSel && reqSel !== MANUAL_REQUESTER) {
      // Contact snapshots come from the API; portal choices also have local copy.
      const opt = requesters.find((r) => r.id === reqSel);
      patch = opt?.contactId
        ? { submittedBy: null, requesterContactId: opt.contactId }
        : { submittedBy: reqSel, submitterName: opt?.name ?? null, submitterEmail: opt?.email ?? null };
    } else if (reqSel === MANUAL_REQUESTER) {
      patch = {
        submittedBy: null, submitterName: reqName.trim() || null, submitterEmail: reqEmail.trim() || null,
        ...(reqEmail.trim()
          ? (saveRequesterContact ? { saveRequesterContact: true } : {})
          : { requesterContactId: null }),
      };
    } else {
      patch = { submittedBy: null, submitterName: null, submitterEmail: null, requesterContactId: null };
    }
    onSave(patch);
    setEditing(false);
  }, [ticket, initialSelection, reqSel, reqName, reqEmail, saveRequesterContact, requesters, onSave]);

  const trust = ticket.requesterContactTrust;
  const needsConfirm = !!ticket.requesterContactId && !merged && !!trust && !trust.confirmed
    && !(REQUESTER_TRUSTED_ORIGINS as readonly string[]).includes(trust.createdVia);

  const confirmContact = useCallback(async () => {
    if (confirming || !ticket.requesterContactId) return;
    setConfirming(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/orgs/contacts/${ticket.requesterContactId}/confirm-requester`, { method: 'POST' }),
        errorFallback: t('ticketFocus.requester.contactConfirm.failed'),
        successMessage: t('ticketFocus.requester.contactConfirm.confirmed'),
      });
      onContactConfirmed();
    } catch (err) {
      handleActionError(err, t('ticketFocus.requester.contactConfirm.failed'));
    } finally {
      setConfirming(false);
    }
  }, [confirming, ticket.requesterContactId, runAction, t, onContactConfirmed]);

  return (
    <section aria-labelledby="ticket-requester-heading">
      <h3 id="ticket-requester-heading" className="text-xs text-muted-foreground">{t('ticketWorkbench.requester.label')}</h3>
      {editing && canEdit ? (
        <StateRegion label={t('ticketWorkbench.requester.label')} className="mt-1 space-y-2">
          <select
            value={reqSel}
            onChange={(e) => { setReqSel(e.target.value); setSaveRequesterContact(false); }}
            className="w-full rounded-md border bg-background px-2 py-1 text-xs"
            data-testid="ticket-workbench-requester-select"
            aria-label={t('ticketWorkbench.requester.label')}
          >
            <option value="">{t('common:states.unknown')}</option>
            {initialSelection && initialSelection !== MANUAL_REQUESTER &&
              !requesters.some((option) => option.id === initialSelection) && (
              <option value={initialSelection}>{ticket.submitterName || ticket.submitterEmail || initialSelection}</option>
            )}
            <TicketRequesterOptions options={requesters} />
            <option value={MANUAL_REQUESTER}>{t('ticketWorkbench.requester.someoneElse')}</option>
          </select>
          <TicketRequesterFailures requesters={requesterRead} testId="ticket-workbench-requester" />
          <p className="text-xs text-muted-foreground">{t('requesterPicker.limitHint')}</p>
          {reqSel === MANUAL_REQUESTER && (
            <div className="space-y-1">
              <input
                value={reqName}
                onChange={(e) => setReqName(e.target.value)}
                maxLength={255}
                placeholder={t('common:labels.name')}
                aria-label={t('ticketWorkbench.requester.nameAria')}
                className="w-full rounded-md border bg-background px-2 py-1 text-xs"
                data-testid="ticket-workbench-requester-name"
              />
              <input
                type="email"
                value={reqEmail}
                onChange={(e) => { setReqEmail(e.target.value); setSaveRequesterContact(false); }}
                maxLength={255}
                placeholder={t('ticketWorkbench.requester.emailPlaceholder')}
                aria-label={t('ticketWorkbench.requester.emailAria')}
                className="w-full rounded-md border bg-background px-2 py-1 text-xs"
                data-testid="ticket-workbench-requester-email"
              />
              <label className="flex items-start gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={saveRequesterContact}
                  onChange={(e) => setSaveRequesterContact(e.target.checked)}
                  disabled={!reqEmail.trim()}
                  data-testid="ticket-workbench-save-requester-contact"
                  className="mt-0.5"
                />
                <span>
                  {t('requesterPicker.saveContact')}
                  <span className="block text-muted-foreground">{t('requesterPicker.saveContactHint')}</span>
                </span>
              </label>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="rounded-md border px-2 py-0.5 text-xs hover:bg-muted"
              data-testid="ticket-workbench-requester-cancel"
            >
              {t('common:actions.cancel')}
            </button>
            <button
              type="button"
              onClick={save}
              className="rounded-md bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground"
              data-testid="ticket-workbench-requester-save"
            >
              {t('common:actions.save')}
            </button>
          </div>
        </StateRegion>
      ) : (
        <div className="group mt-0.5 flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium" data-testid="ticket-workbench-requester">
              {ticket.submitterName ?? ticket.submitterEmail ?? t('common:states.unknown')}
            </p>
            {ticket.submitterEmail && ticket.submitterName && (
              <a href={`mailto:${ticket.submitterEmail}`} className="block truncate text-xs text-muted-foreground hover:underline" data-testid="ticket-workbench-requester-email-link">
                {ticket.submitterEmail}
              </a>
            )}
            {!ticket.submitterEmail && (
              <p className="text-xs text-muted-foreground" data-testid="ticket-workbench-requester-no-email">{t('ticketFocus.requester.noEmail')}</p>
            )}
            {/* A contact has no page of its own: the link names the list it opens. */}
            {mayOpenOrg && ticket.requesterContactId && ticket.orgName && (
              <EntityLink kind="org" id={ticket.orgId} hash="contacts" name={t('ticketWorkbench.requester.contactsOf', { org: ticket.orgName })}
                tone="muted" className="text-xs" testId="ticket-workbench-requester-contacts" />
            )}
          </div>
          {canEdit && <button
            type="button"
            onClick={openEditor}
            className="shrink-0 rounded px-1 text-xs text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
            data-testid="ticket-workbench-requester-edit"
          >
            {t('common:actions.edit')}
          </button>}
        </div>
      )}
      {ticket.assist && (
        // Requester-supplied and device-attested text: plain text nodes only.
        <div className="mt-1 space-y-1 text-xs text-muted-foreground" data-testid="ticket-requester-assist">
          <p className="break-words [overflow-wrap:anywhere]" data-testid="ticket-requester-assist-account">
            {assistAccountLine(ticket.assist, t)}
            {!ticket.requesterContactId && <> {t('ticketFocus.requester.assist.notLinked')}</>}
          </p>
          {ticket.assist.contactHint?.trim() && (
            <p className="break-words [overflow-wrap:anywhere]" data-testid="ticket-requester-assist-contact-hint">
              {t('ticketFocus.requester.assist.contactHint', { hint: isolate(ticket.assist.contactHint.trim()) })}
            </p>
          )}
          {ticket.assist.hasConversation && (
            <>
              <button
                ref={conversationLinkRef}
                type="button"
                onClick={() => setConversationOpen(true)}
                className="text-left font-medium text-primary hover:underline"
                data-testid="ticket-requester-assist-conversation"
              >
                {t('ticketFocus.requester.assist.conversation.open')}
              </button>
              <TicketAssistConversation ticketId={ticket.id} open={conversationOpen} onClose={() => setConversationOpen(false)} />
            </>
          )}
          {/* Wants a person is the focus header's chip (#13240 W07), not repeated here. */}
          {ticket.assist.blocking && (
            <div className="flex flex-wrap gap-1">
              <span className="inline-flex items-center rounded-md border border-warning/30 bg-warning/10 px-1.5 py-0.5 font-medium text-warning-ink" data-testid="ticket-requester-assist-blocking">
                {t('ticketFocus.requester.assist.blocking')}
              </span>
            </div>
          )}
        </div>
      )}
      {needsConfirm && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span
            className="inline-flex items-center rounded-md border border-warning/30 bg-warning/10 px-1.5 py-0.5 font-medium text-warning-ink"
            data-testid="ticket-requester-unconfirmed"
          >
            {t('ticketFocus.requester.contactConfirm.badge')}
          </span>
          {canWriteOrg && <><button
            type="button"
            onClick={() => void confirmContact()}
            disabled={confirming}
            className="rounded-md border px-2 py-0.5 font-medium hover:bg-muted disabled:opacity-50"
            data-testid="ticket-requester-confirm"
          >
            {t('ticketFocus.requester.contactConfirm.confirm')}
          </button>
          <span className="text-muted-foreground">{t('ticketFocus.requester.contactConfirm.hint')}</span></>}
        </div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs empty:hidden">
        {ticket.requesterContactId && !merged && (
          // Both render nothing (and fetch nothing) unless the server's
          // caller-verification flag is on.
          <>
            <TicketVerificationBadge orgId={ticket.orgId} ticketId={ticket.id} revision={callerRevision} />
            {canWriteOrg && <CallerVerificationEntry
              orgId={ticket.orgId}
              initialContactId={ticket.requesterContactId}
              lockContact
              ticketId={ticket.id}
              hash={verificationHash}
              onChanged={onCallerChanged}
            />}
          </>
        )}
        {/* Renders nothing unless the Operator flag is on and the org can run offboarding. */}
        <OffboardPersonLauncher orgId={ticket.orgId} source="ticket" contactId={ticket.requesterContactId ?? null} personHint={ticket.submitterEmail ?? null} label={ticket.submitterName ?? ticket.submitterEmail ?? null} />
        {/* Same gate, onboarding recipe. The requester pre-fills the new hire's MANAGER, never the new hire. */}
        <OnboardPersonLauncher orgId={ticket.orgId} source="ticket" requesterContactId={ticket.requesterContactId ?? null} requesterLabel={ticket.submitterName ?? ticket.submitterEmail ?? null} />
      </div>
    </section>
  );
}
