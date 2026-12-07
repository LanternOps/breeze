import { z } from 'zod';

export const assistRequestCreateSchema = z.object({
  entryPoint: z.enum(['form', 'chat']),
  text: z.string().trim().min(1).max(10_000),
  subject: z.string().trim().min(1).max(120).optional(),
  blocking: z.boolean().default(false),
  wantsPerson: z.boolean().default(false),
  contactHint: z.string().trim().max(200).optional(),
  sessionId: z.string().uuid().optional(),
  clientNonce: z.string().uuid(),
}).refine(
  (request) => request.entryPoint === 'chat' || (request.subject === undefined && request.sessionId === undefined),
  { message: 'Subject and session ID are available for chat requests' },
);

export type AssistRequestCreate = z.infer<typeof assistRequestCreateSchema>;
export type AssistRequestState = 'open' | 'waiting' | 'done';

export interface AssistRequestSummary {
  id: string;
  number: string;
  subject: string;
  state: AssistRequestState;
  createdAt: string;
  lastActivityAt: string;
  unread: boolean;
  lastReplyBy: string | null;
}

export const assistReplySchema = z.object({
  body: z.string().trim().max(10_000).default(''),
  attachmentIds: z.array(z.string().uuid()).max(5).default([]),
  clientNonce: z.string().uuid(),
}).refine((reply) => reply.body.length > 0 || reply.attachmentIds.length > 0, {
  message: 'A reply requires text or an attachment',
});

export type AssistReply = z.infer<typeof assistReplySchema>;

export interface AssistThreadMessage {
  id: string;
  from: 'you' | 'staff';
  authorName: string | null;
  body: string;
  createdAt: string;
  attachments: Array<{ id: string; filename: string; contentType: string; byteSize: number }>;
}

export interface AssistRequestThread {
  request: AssistRequestSummary & { activitySeq: string };
  messages: AssistThreadMessage[];
  live: { name: string } | null;
  cursor: string;
}
