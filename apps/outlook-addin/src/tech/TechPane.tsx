/**
 * Tech-persona pane shell (spec §3, Task 22): reads the open message's email
 * identity, fetches its context (org/contacts/tickets), and renders
 * ContextCard + TicketList. State machine per item-generation bump:
 *
 *   mount / generation change
 *     -> readEmailIdentity()
 *     -> mode 'compose'     -> disabled explanatory state (no fetch)
 *     -> mode 'none'        -> empty state (no fetch)
 *     -> sharedMailbox      -> informational notice (no fetch; actions stay hidden — v1)
 *     -> else               -> fetchEmailContext({...identity, itemGeneration})
 *
 * A rapid item switch aborts the in-flight fetch (AbortController) AND — belt
 * and suspenders against a response that started before the abort landed —
 * discards any response whose echoed `itemGeneration` no longer matches the
 * store's current generation.
 *
 * What the technician did or typed is kept per email (paneMemory.ts), and every
 * callback below writes to the email it was rendered for. So an answer that
 * arrives after a switch never shows on the next email, and waits on its own.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { TechPersonaSession } from '@breeze/office-addin-core';
import { readEmailIdentity, type EmailIdentity } from './emailIdentity';
import { createItemGenerationStore } from './itemGeneration';
import { fetchEmailContext, onRequestWorked, type EmailContextResponse } from './api';
import { contactInEffect, peopleOf } from './contactChoice';
import { ContextCard } from './ContextCard';
import { TicketList } from './TicketList';
import { LinkEmailAction, MessageLinkedElsewhereNotice } from './LinkEmailAction';
import { CreateTicketForm } from './CreateTicketForm';
import { TimeWidget } from './TimeWidget';
import { describeError, SIGN_IN_SENTENCES, ticketName } from './messages';
import { PaneNoticeBar } from './PaneNoticeBar';
import {
  dropNotice,
  EMPTY_EMAIL_UI,
  leaveEmail,
  updateEmail,
  type EmailUi,
  type PaneMemory,
  type PaneTicket,
} from './paneMemory';
import { isTicketDraftTouched } from './ticketDraft';
import { getMailboxItemOrNull, readBodyText } from '../tools/mailbox';

export interface TechPaneProps {
  session: TechPersonaSession;
}

type PaneState =
  | { kind: 'loading' }
  | { kind: 'compose' }
  | { kind: 'none' }
  | { kind: 'shared-mailbox' }
  | {
      kind: 'ready';
      /** Which entry of the pane's memory belongs to this email. */
      emailKey: string;
      context: EmailContextResponse;
      identity: EmailIdentity;
      bodyText: string;
      /** readBodyText threw (offline/permission getAsync error) — the pane
       *  still renders (never-block contract), but link/create must not
       *  silently ship an empty-body comment without the tech's say-so. */
      bodyReadFailed: boolean;
      /** The list could not be read again after an action. */
      listStale: boolean;
    }
  | { kind: 'error'; message: string };

// Module-level so the store survives re-renders but is fresh per pane mount
// in tests (each render() call gets a new TechPane instance).
function useItemGenerationStore() {
  const [store] = useState(() => createItemGenerationStore());
  return store;
}

/**
 * The same email has to get the same key when the technician comes back, and
 * two emails never the same one. An email without an id gets a key for this
 * visit alone: nothing of it can be brought back, and nothing can be mixed up.
 */
function emailKeyOf(identity: EmailIdentity, itemId: string | undefined, generation: number): string {
  if (identity.internetMessageId) return `message:${identity.internetMessageId}`;
  return itemId ? `item:${itemId}` : `visit:${generation}`;
}

function contextRequest(identity: EmailIdentity, from: NonNullable<EmailIdentity['from']>, generation: number) {
  return {
    from,
    sender: identity.sender,
    internetMessageId: identity.internetMessageId,
    references: identity.references,
    inReplyTo: identity.inReplyTo,
    subject: identity.subject,
    conversationId: identity.conversationId,
    itemGeneration: generation,
  };
}

const LOAD_FAILED = {
  failed: 'The tickets for this email could not be loaded.',
  forbidden: 'You may not see tickets. Ask your administrator for the right to read tickets.',
};

export function TechPane({ session: _session }: TechPaneProps) {
  const store = useItemGenerationStore();
  const [state, setState] = useState<PaneState>({ kind: 'loading' });
  const [memory, setMemory] = useState<PaneMemory>({});
  const currentKeyRef = useRef<string | null>(null);
  const controllerRef = useRef(new AbortController());
  const refreshSeqRef = useRef(0);
  const paneRef = useRef<HTMLDivElement>(null);

  const updateUi = useCallback((key: string, change: (ui: EmailUi) => EmailUi): void => {
    setMemory((current) => updateEmail(current, key, change));
  }, []);

  const load = useCallback(
    async (generation: number, signal: AbortSignal) => {
      // Drop the previous item's ready state at once: until this item's
      // context arrives, nothing from the last email may stay rendered or
      // clickable (a ticket created in that window would mix the two).
      setState({ kind: 'loading' });
      const leaving = currentKeyRef.current;
      currentKeyRef.current = null;
      if (leaving) setMemory((current) => leaveEmail(current, leaving));
      const itemId = (getMailboxItemOrNull() as { itemId?: string } | undefined)?.itemId;
      let identity: EmailIdentity;
      try {
        identity = await readEmailIdentity();
      } catch (err) {
        if (signal.aborted) return;
        console.warn('TechPane: failed to read the open message', err);
        setState({ kind: 'error', message: 'The open email could not be read.' });
        return;
      }
      if (signal.aborted || generation !== store.current()) return;

      if (identity.mode === 'compose') {
        setState({ kind: 'compose' });
        return;
      }
      if (identity.mode === 'none') {
        setState({ kind: 'none' });
        return;
      }
      if (identity.sharedMailbox) {
        setState({ kind: 'shared-mailbox' });
        return;
      }
      if (!identity.from) {
        // No usable sender to resolve against — treat like an empty item.
        setState({ kind: 'none' });
        return;
      }

      try {
        const context = await fetchEmailContext(contextRequest(identity, identity.from, generation), { signal });
        // Belt-and-suspenders: the abort may not have landed before the
        // response resolved, and the echoed itemGeneration is the authority.
        if (signal.aborted || generation !== store.current() || context.itemGeneration !== store.current())
          return;

        // Body text for the create-ticket description and the link-email quote.
        // Never blocks the pane on failure (an offline/permission getAsync
        // error) — but the failure is REMEMBERED (`bodyReadFailed`) so
        // link/create actions warn and require an explicit confirm before
        // shipping a comment with no body.
        const item = getMailboxItemOrNull();
        let bodyText = '';
        let bodyReadFailed = false;
        if (item) {
          try {
            bodyText = await readBodyText(item);
          } catch (err) {
            console.warn('TechPane: failed to read the message body', err);
            bodyText = '';
            bodyReadFailed = true;
          }
        }
        if (signal.aborted || generation !== store.current()) return;

        const emailKey = emailKeyOf(identity, itemId, generation);
        currentKeyRef.current = emailKey;
        setState({ kind: 'ready', emailKey, context, identity, bodyText, bodyReadFailed, listStale: false });
      } catch (err) {
        if (signal.aborted || generation !== store.current()) return;
        setState({ kind: 'error', message: describeError(err, LOAD_FAILED) });
      }
    },
    [store],
  );

  const startLoad = useCallback(
    (generation: number) => {
      controllerRef.current.abort();
      controllerRef.current = new AbortController();
      void load(generation, controllerRef.current.signal);
    },
    [load],
  );

  useEffect(() => {
    startLoad(store.current());
    const unsubscribe = store.subscribe(startLoad);
    return () => {
      controllerRef.current.abort();
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- store is stable for the pane's lifetime
  }, []);

  // A button that did its work often goes with what it stood in. The browser
  // then puts the keyboard at the top of an empty document; keep it in the pane.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    let lastFocused: Node | null = null;
    const remember = (event: FocusEvent): void => {
      lastFocused = event.target as Node;
    };
    const observer = new MutationObserver(() => {
      if (!lastFocused || lastFocused.isConnected) return;
      lastFocused = null;
      if (document.activeElement === document.body) pane.focus({ preventScroll: true });
    });
    pane.addEventListener('focusin', remember);
    observer.observe(pane, { childList: true, subtree: true });
    return () => {
      pane.removeEventListener('focusin', remember);
      observer.disconnect();
    };
  }, []);

  useEffect(() => onRequestWorked(() => setMemory((current) => dropNotice(current, SIGN_IN_SENTENCES))), []);

  /** Reads the lists again for the same email; forms and choices stay. */
  async function refreshContext(identity: EmailIdentity, key: string): Promise<void> {
    // By email, not by visit: the technician may have left and come back.
    if (!identity.from || key !== currentKeyRef.current) return;
    const generation = store.current();
    const { signal } = controllerRef.current;
    const seq = ++refreshSeqRef.current;
    const superseded = () =>
      signal.aborted || generation !== store.current() || seq !== refreshSeqRef.current;
    try {
      const context = await fetchEmailContext(contextRequest(identity, identity.from, generation), { signal });
      if (superseded() || context.itemGeneration !== generation) return;
      setState((current) => (current.kind === 'ready' ? { ...current, context, listStale: false } : current));
    } catch (err) {
      if (superseded()) return;
      console.warn('TechPane: failed to read the ticket list again', err);
      setState((current) => (current.kind === 'ready' ? { ...current, listStale: true } : current));
    }
  }

  function retryLoad(): void {
    startLoad(store.current());
  }

  async function retryBodyRead(): Promise<void> {
    if (state.kind !== 'ready') return;
    const generation = store.current();
    const item = getMailboxItemOrNull();
    if (!item) return;
    try {
      const bodyText = await readBodyText(item);
      // An item switch mid-read supersedes this retry — load() owns the state.
      if (generation !== store.current()) return;
      setState((current) =>
        current.kind === 'ready' ? { ...current, bodyText, bodyReadFailed: false } : current,
      );
    } catch (err) {
      console.warn('TechPane: failed to read the message body', err);
    }
  }

  const emailKey = state.kind === 'ready' ? state.emailKey : null;
  const ui = (emailKey && memory[emailKey]) || EMPTY_EMAIL_UI;

  return (
    <div
      ref={paneRef}
      tabIndex={-1}
      className="flex h-screen flex-col gap-3 overflow-y-auto p-3 outline-none"
    >
      <PaneNoticeBar
        notice={ui.notice}
        onDismiss={() => {
          if (emailKey) updateUi(emailKey, (current) => ({ ...current, notice: null }));
        }}
      />
      {renderBody()}
    </div>
  );

  function renderBody() {
    switch (state.kind) {
      case 'loading':
        return (
          <div role="status" data-testid="tech-loading-state" className="text-sm text-gray-600">
            Loading…
          </div>
        );
      case 'compose':
        return (
          <div data-testid="tech-compose-state" className="text-sm text-gray-500">
            Ticketing isn&apos;t available while composing — open a received message to see its context.
          </div>
        );
      case 'none':
        return (
          <div data-testid="tech-empty-state" className="text-sm text-gray-400">
            Select a message to see its ticket context.
          </div>
        );
      case 'shared-mailbox':
        return (
          <div data-testid="tech-shared-mailbox-notice" className="text-sm text-amber-700">
            Shared mailboxes aren&apos;t supported yet
          </div>
        );
      case 'error':
        return (
          <div
            role="alert"
            data-testid="tech-error-state"
            className="flex flex-col items-start gap-2 rounded-md border border-red-300 bg-red-50 p-2 text-xs text-red-700"
          >
            <span>{state.message}</span>
            <button
              type="button"
              data-testid="tech-error-retry"
              onClick={retryLoad}
              className="rounded-md border border-red-300 px-2 py-1 font-medium hover:bg-red-100"
            >
              Try again
            </button>
          </div>
        );
      case 'ready':
        return renderReady(state);
    }
  }

  function renderReady(ready: Extract<PaneState, { kind: 'ready' }>) {
    const { context, identity, bodyText, emailKey: key } = ready;
    const update = (change: (current: EmailUi) => EmailUi): void => updateUi(key, change);
    const org = ui.manualOrg ?? context.org;
    // The server looked up tickets and counts for its own match alone.
    const orgLookedUp = Boolean(org && org.id === context.org?.id);
    const people = peopleOf(context.contacts, org?.id ?? null);
    const contact = contactInEffect(people, ui.contact);
    // A failed body read gates the link/create actions behind an explicit
    // confirm (or a successful retry) — an unacked failure must never
    // silently produce a headers-only ticket comment.
    const bodyActionsBlocked = ready.bodyReadFailed && !ui.bodyWarningAcked;
    const { selectedTicket, linkedTicket } = ui;

    const setError = (message: string | null): void =>
      update((current) => ({ ...current, notice: message ? { tone: 'error', text: message } : null }));
    const setBusy = (busy: boolean): void => update((current) => ({ ...current, busy }));
    const refresh = (): void => void refreshContext(identity, key);

    /** The email is on `ticket` now. It becomes the chosen one unless the
     *  technician chose another while the answer was on its way. */
    const markLinked = (ticket: PaneTicket, text: string | null, pressedOn: PaneTicket | null): void => {
      update((current) => ({
        ...current,
        linkedTicket: ticket,
        selectedTicket:
          !current.selectedTicket || current.selectedTicket.id === pressedOn?.id
            ? ticket
            : current.selectedTicket,
        notice: text ? { tone: 'success', text } : null,
      }));
      refresh();
    };
    const showOtherTicket = (ticket: PaneTicket): void => {
      update((current) => ({ ...current, formOpen: false }));
      markLinked(ticket, null, selectedTicket);
    };
    const selectTicket = (ticket: PaneTicket): void =>
      update((current) => ({ ...current, selectedTicket: ticket, formOpen: false }));

    // A thread match names its own organization; every other row comes from the
    // list of the one the server found.
    const selectedTicketOrgId =
      (selectedTicket && 'orgId' in selectedTicket && selectedTicket.orgId) || context.org?.id || null;
    // One message is on one ticket. Without a message id the server cannot
    // tell, and neither can the pane.
    const settledOn = linkedTicket && identity.internetMessageId ? linkedTicket : null;
    const canCreate = !settledOn || ui.formOpen || isTicketDraftTouched(ui.ticketDraft);

    return (
      <>
        <ContextCard
          org={org}
          orgSummary={orgLookedUp ? context.orgSummary : null}
          contacts={people}
          selectedContact={contact}
          severalOrganizations={!org && context.contacts.length > 0}
          headerCapable={identity.headerCapable}
          inboundPathConfigured={context.inboundPathConfigured}
          onOrgSelected={(picked) =>
            update((current) => ({
              ...current,
              manualOrg: picked.id === context.org?.id ? null : picked,
              // A ticket chosen from the other organization's list goes with
              // it; the one this email is on stays.
              selectedTicket:
                picked.id === org?.id || current.selectedTicket?.id === current.linkedTicket?.id
                  ? current.selectedTicket
                  : null,
            }))
          }
          onContactSelected={(picked) =>
            update((current) => ({
              ...current,
              contact: picked,
              // The latest choice counts, also over one made in the form.
              ticketDraft: current.ticketDraft && { ...current.ticketDraft, requesterMode: 'auto' },
            }))
          }
        />
        <TicketList
          threadMatchedTicket={context.threadMatchedTicket}
          openTickets={orgLookedUp ? context.openTickets : []}
          recentTickets={orgLookedUp ? context.recentTickets : []}
          selectedTicketId={selectedTicket?.id ?? null}
          linkedTicket={linkedTicket}
          lookup={orgLookedUp ? 'looked-up' : org ? 'not-looked-up' : 'no-organization'}
          stale={ready.listStale}
          onRetry={refresh}
          onSelect={selectTicket}
        />

        {canCreate && (
          <button
            type="button"
            data-testid="create-ticket-button"
            aria-expanded={ui.formOpen}
            onClick={() =>
              update((current) => ({
                ...current,
                formOpen: !current.formOpen,
                ticketRestored: !current.formOpen && isTicketDraftTouched(current.ticketDraft),
                selectedTicket: current.formOpen ? current.selectedTicket : null,
              }))
            }
            className="w-fit rounded-md border border-gray-300 px-2 py-1 text-sm hover:bg-gray-50"
          >
            {ui.formOpen ? 'Close new ticket' : 'Create ticket from this email'}
          </button>
        )}

        {bodyActionsBlocked && (selectedTicket || ui.formOpen) && (
          <div
            data-testid="body-read-warning"
            className="flex flex-col gap-1 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800"
          >
            <span>
              Couldn&apos;t read this email&apos;s body — the ticket would only carry the
              message headers.
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                data-testid="body-read-retry"
                onClick={() => void retryBodyRead()}
                className="rounded-md border border-amber-400 bg-amber-100 px-2 py-1 hover:bg-amber-200"
              >
                Retry
              </button>
              <button
                type="button"
                data-testid="body-read-continue"
                onClick={() => update((current) => ({ ...current, bodyWarningAcked: true }))}
                className="rounded-md border border-gray-300 px-2 py-1 hover:bg-gray-50"
              >
                Continue without body
              </button>
            </div>
          </div>
        )}

        {selectedTicket && settledOn && settledOn.id !== selectedTicket.id && (
          <MessageLinkedElsewhereNotice ticket={settledOn} onShowTicket={() => selectTicket(settledOn)} />
        )}

        {selectedTicket &&
          !settledOn &&
          linkedTicket?.id !== selectedTicket.id &&
          !bodyActionsBlocked && (
            <LinkEmailAction
              // Keyed to the ticket: a conflict and its follow-up button
              // belong to the ticket they were raised for.
              key={selectedTicket.id}
              ticket={selectedTicket}
              identity={identity}
              bodyText={bodyText}
              orgId={selectedTicketOrgId}
              // The card can show a person of another organization than the
              // ticket's, when one was picked by hand.
              requester={
                contact?.kind === 'portal_user' && contact.orgId === selectedTicketOrgId
                  ? { kind: 'portal_user', id: contact.id }
                  : { kind: 'raw' }
              }
              busy={ui.busy}
              onBusyChange={setBusy}
              onOutcomeUnknown={refresh}
              onDone={(done) => {
                if (done.kind === 'linked') {
                  const name = ticketName(selectedTicket);
                  markLinked(
                    selectedTicket,
                    done.result.alreadyLinked
                      ? `This email was already linked to ${name}.`
                      : `Email linked to ${name}.`,
                    selectedTicket,
                  );
                } else {
                  const name = ticketName(done.result.ticket);
                  markLinked(
                    done.result.ticket,
                    done.result.alreadyExisted
                      ? `This email already has a ticket: ${name}.`
                      : `Follow-up ticket ${name} created.`,
                    selectedTicket,
                  );
                }
              }}
              onBanner={setError}
              onShowTicket={showOtherTicket}
            />
          )}

        {ui.formOpen && !bodyActionsBlocked && (
          <CreateTicketForm
            // Keyed to the item: the form starts from its props, so a
            // different email always gets a fresh form.
            key={context.itemGeneration}
            context={context}
            identity={identity}
            bodyText={bodyText}
            orgOverride={ui.manualOrg}
            contact={contact}
            draft={ui.ticketDraft}
            onDraftChange={(change) =>
              update((current) => ({ ...current, ticketDraft: change(current.ticketDraft) }))
            }
            restored={ui.ticketRestored}
            onStartOver={() => update((current) => ({ ...current, ticketRestored: false }))}
            busy={ui.busy}
            onBusyChange={setBusy}
            onOutcomeUnknown={() => {
              update((current) => ({ ...current, createUnknown: true }));
              refresh();
            }}
            onDone={(result) => {
              const name = ticketName(result.ticket);
              // The server returned the older ticket and took nothing of this
              // press, so what was typed here must not go with it.
              const typed = ui.ticketDraft?.subjectDirty || ui.ticketDraft?.descriptionDirty;
              const textNotTaken = result.alreadyExisted && typed;
              if (!textNotTaken) {
                update((current) => ({
                  ...current,
                  formOpen: false,
                  ticketDraft: null,
                  ticketRestored: false,
                  createUnknown: false,
                }));
              }
              const existed = `This email already has a ticket: ${name}.`;
              // An earlier press without an answer may have made that ticket,
              // with this text in it.
              const keptText = ui.createUnknown
                ? 'This email already has a ticket. Compare it with your text, which is kept in the form.'
                : `${existed} Your text was not added to it. It is kept in the form.`;
              markLinked(
                result.ticket,
                textNotTaken
                  ? keptText
                  : result.alreadyExisted
                    ? existed
                    : `Ticket ${name} created.`,
                null,
              );
            }}
            onBanner={setError}
            onCancel={() => update((current) => ({ ...current, formOpen: false }))}
            onShowTicket={showOtherTicket}
            onDraftSuggestedDuration={(minutes) =>
              update((current) => ({ ...current, suggestedDurationMinutes: minutes }))
            }
          />
        )}

        <TimeWidget
          // A fresh widget per email: its prompts describe one ticket.
          key={key}
          linkedTicket={selectedTicket}
          suggestedDurationMinutes={ui.suggestedDurationMinutes}
          draft={ui.timeDraft}
          onDraftChange={(change) =>
            update((current) => ({ ...current, timeDraft: change(current.timeDraft) }))
          }
          restored={ui.timeRestored}
          onBanner={setError}
          onResult={(text) =>
            update((current) => ({
              ...current,
              timeRestored: false,
              notice: { tone: 'success', text },
            }))
          }
        />
      </>
    );
  }
}
