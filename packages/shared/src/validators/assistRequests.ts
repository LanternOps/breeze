import { z } from 'zod';
import { TICKET_ATTACHMENT_LIMITS } from '../constants/ticketAttachments';
import { cleanAssistSubject } from '../utils/assistRequestSubject';
import { semverCompare } from '../utils/semverCompare';

export const ASSIST_REQUEST_ENTRY_POINTS = ['form', 'chat', 'technician'] as const;
export type AssistRequestEntryPoint = typeof ASSIST_REQUEST_ENTRY_POINTS[number];

export const ASSIST_START_REFUSALS = [
  'requests_off', 'messaging_off', 'agent_unsupported', 'no_recipient',
  'recipient_changed', 'no_permission', 'rate_limited',
  // Breeze Assist on the device is refused right now (quarantined, decommissioned
  // or a suspended agent). An offline device is not unreachable: the request waits.
  'device_unreachable',
] as const;
export type AssistStartRefusal = typeof ASSIST_START_REFUSALS[number];

// First agent release with Requests.
export const ASSIST_START_CHAT_MIN_AGENT_VERSION = '0.132.0';

export function agentSupportsAssistStart(agentVersion: string | null | undefined): boolean {
  if (typeof agentVersion !== 'string') return false;
  const cmp = semverCompare(agentVersion.trim(), ASSIST_START_CHAT_MIN_AGENT_VERSION);
  return cmp !== null && cmp >= 0;
}

// PostgreSQL text accepts tabs and line breaks, and refuses NUL. Preserve the
// input limit while counting required content after stripping control bytes.
function assistText(max: number) {
  return z.string().trim().max(max)
    .refine((text) => !text.includes('\0'), { message: 'NUL characters are invalid in request text' })
    .overwrite((text) => text.replace(/[\x01-\x08\x0b\x0c\x0e-\x1f]/g, '').trim());
}

export const assistRequestStartSchema = z.object({
  recipientRef: z.string().min(1).max(512),
  subject: assistText(480).overwrite(cleanAssistSubject).max(120),
  message: assistText(10_000).min(1),
  clientNonce: z.string().uuid(),
});

export type AssistRecipient = {
  ref: string;
  displayName: string;
  signedInNow?: true;
  openRequests: { ticketId: string; number: string; subject: string }[];
};

export type AssistRecipientsResponse = {
  available: boolean;
  reason?: AssistStartRefusal;
  recipients: AssistRecipient[];
};

export type AssistRequestStartResult = {
  ticketId: string;
  ticketNumber: string;
  requestId: string;
  commentId: string;
  created: boolean;
};

export const assistRequestCreateSchema = z.object({
  entryPoint: z.enum(['form', 'chat']),
  text: assistText(10_000).min(1),
  subject: assistText(120)
    .overwrite(cleanAssistSubject)
    .min(1).optional(),
  blocking: z.boolean().default(false),
  wantsPerson: z.boolean().default(false),
  contactHint: assistText(200).optional(),
  sessionId: z.string().uuid().optional(),
  clientNonce: z.string().uuid(),
}).refine(
  (request) => request.entryPoint === 'chat' || (request.subject === undefined && request.sessionId === undefined),
  { message: 'Subject and session ID are available for chat requests' },
);

export type AssistRequestCreate = z.infer<typeof assistRequestCreateSchema>;
export type AssistRequestState = 'open' | 'waiting' | 'done';

export interface AssistOwnerRevision {
  ownerKey: string;
  /** Compare this opaque digest by equality. */
  revision: string;
}

export interface AssistRequestsUnread {
  /** Total number of visible unread requests for this owner. */
  count: number;
  open: number;
  revision?: string;
  /** Up to 200 unread requests, newest staff activity first. Sequences are decimal 64-bit integers. */
  unread: Array<{
    id: string;
    activitySeq: string;
    /** Set when a technician started the request and the person has never read it. */
    started?: true;
  }>;
}

export interface AssistRequestSummary {
  id: string;
  number: string;
  subject: string;
  state: AssistRequestState;
  createdAt: string;
  lastActivityAt: string;
  unread: boolean;
  lastReplyBy: string | null;
  lastReplyAt: string | null;
}

export const assistReplySchema = z.object({
  body: assistText(10_000).default(''),
  attachmentIds: z.array(z.string().uuid()).max(TICKET_ATTACHMENT_LIMITS.maxPerComment)
    .refine(ids => new Set(ids.map(id => id.toLowerCase())).size === ids.length, {
      message: 'Each attachment ID must be unique',
    }).default([]),
  clientNonce: z.string().uuid(),
}).refine((reply) => reply.body.length > 0 || reply.attachmentIds.length > 0, {
  message: 'A reply requires text or an attachment',
});

export type AssistReply = z.infer<typeof assistReplySchema>;

export type AssistAttachmentUploadErrorCode =
  | 'too_large'
  | 'dimensions_too_large'
  | 'unsupported_type'
  | 'rate_limited'
  | 'storage_unavailable';

export interface AssistRequestAttachment {
  id: string;
  filename: string;
  contentType: string;
  byteSize: number;
}

export interface AssistThreadMessage {
  id: string;
  from: 'you' | 'staff';
  authorName: string | null;
  body: string;
  createdAt: string;
  attachments: AssistRequestAttachment[];
}

export interface AssistRequestThread {
  request: AssistRequestSummary & { activitySeq: string; startedBy?: { name: string } | null };
  messages: AssistThreadMessage[];
  truncated: boolean;
  live: { name: string } | null;
  cursor: string;
}
