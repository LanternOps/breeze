import type { AssistRecipient, AssistRecipients, StartBody, StartFailure, startAssistRequest } from '../../services/assistStart';
import { messageLimit, startErrorCopy } from './startChatCopy';

export const subjectLimit = 120;
export { messageLimit };

export function orderRecipients(recipients: AssistRecipient[]): AssistRecipient[] {
  return [...recipients].sort((a, b) =>
    Number(!!b.signedInNow) - Number(!!a.signedInNow) || a.displayName.localeCompare(b.displayName));
}

export function initialRecipient(recipients: AssistRecipient[]): string | null {
  return recipients.length === 1 ? recipients[0].ref : null;
}

export function subjectFromMessage(message: string): string {
  const line = message.split(/[\r\n]/).find(part => part.trim());
  return line?.trim().slice(0, subjectLimit).replace(/[\uD800-\uDBFF]$/, '') ?? '';
}

export function canSend({ recipientRef, message, sending }: {
  recipientRef: string | null; message: string; sending: boolean;
}): boolean {
  return !!recipientRef && !sending && !!message.trim() && message.length <= messageLimit;
}

export interface StartChatDraft {
  recipientRef: string | null;
  subject: string;
  subjectEdited: boolean;
  message: string;
  clientNonce: string | null;
}

export function createStartChatDraft(recipientRef: string | null): StartChatDraft {
  return { recipientRef, subject: '', subjectEdited: false, message: '', clientNonce: null };
}

export function editDraft(draft: StartChatDraft, change:
  { recipientRef: string | null } | { subject: string } | { message: string },
): StartChatDraft {
  const next = { ...draft, ...change };
  if ('subject' in change) next.subjectEdited = true;
  if ('message' in change && !draft.subjectEdited) next.subject = subjectFromMessage(change.message);
  if (draft.message !== next.message || draft.subject !== next.subject || draft.recipientRef !== next.recipientRef) {
    next.clientNonce = null;
  }
  return next;
}

export function reconcileRecipients(draft: StartChatDraft, recipients: AssistRecipient[]): StartChatDraft {
  return recipients.some(account => account.ref === draft.recipientRef)
    ? draft : editDraft(draft, { recipientRef: null });
}

export function afterFailure(draft: StartChatDraft, reason: StartFailure['reason']): StartChatDraft {
  return reason === 'nonce_conflict' ? { ...draft, clientNonce: null } : draft;
}

export function planOutcome(attempt: { draft: StartChatDraft }, result: Awaited<ReturnType<typeof startAssistRequest>>) {
  if (result.ok) {
    return {
      kind: 'open', ticketId: result.ticketId,
      options: { composeMode: 'reply', focusComposer: true, joinLive: true },
    } as const;
  }
  return {
    kind: 'retry', draft: afterFailure(attempt.draft, result.reason),
    error: startErrorCopy(result), reload: result.reason === 'recipient_changed',
  } as const;
}

// Store the nonce before dispatch. An ambiguous result must replay the same request.
export function prepareSend(draft: StartChatDraft, generate: () => string):
  { draft: StartChatDraft; body: StartBody } | null {
  const { recipientRef, subject, message } = draft;
  if (!recipientRef || !canSend({ recipientRef, message, sending: false })) return null;
  const clientNonce = draft.clientNonce ?? generate();
  return { draft: { ...draft, clientNonce }, body: { recipientRef, subject, message, clientNonce } };
}

export function chatAvailability(result: AssistRecipients | null) {
  if (!result) return { enabled: false, reason: null };
  if (!result.available || !result.recipients.length) {
    return { enabled: false, reason: result.reason ?? 'no_recipient' as const };
  }
  return { enabled: true, reason: null };
}
