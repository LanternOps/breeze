import { z } from 'zod';
import { TICKET_ATTACHMENT_LIMITS } from '../constants/ticketAttachments';
import { stripAssistSubjectBidi } from '../utils/assistRequestSubject';

// PostgreSQL text accepts tabs and line breaks, and refuses NUL. Preserve the
// input limit while counting required content after stripping control bytes.
function assistText(max: number) {
  return z.string().trim().max(max)
    .refine((text) => !text.includes('\0'), { message: 'NUL characters are invalid in request text' })
    .overwrite((text) => text.replace(/[\x01-\x08\x0b\x0c\x0e-\x1f]/g, '').trim());
}

export const assistRequestCreateSchema = z.object({
  entryPoint: z.enum(['form', 'chat']),
  text: assistText(10_000).min(1),
  subject: assistText(120)
    .overwrite(text => stripAssistSubjectBidi(text).replace(/[\t\r\n\u2028\u2029]+/g, ' ').trim())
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
  unread: Array<{ id: string; activitySeq: string }>;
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
  request: AssistRequestSummary & { activitySeq: string };
  messages: AssistThreadMessage[];
  truncated: boolean;
  live: { name: string } | null;
  cursor: string;
}
