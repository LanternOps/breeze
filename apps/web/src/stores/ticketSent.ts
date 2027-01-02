import type { TicketComment, TicketDetail } from '../components/tickets/ticketConfig';
import type { ServerRead } from '../lib/outcomeCheck';

export interface SentMessage { content: string; isPublic: boolean; attachmentIds: string[] }

/** A message whose answer was lost: the server can have stored it at any time since the press. */
export interface LostMessage extends SentMessage {
  userId: string | undefined;
  /** The comments that this tab knew at the press. */
  before: ReadonlySet<string>;
  pressedAt: number;
}

type Conversation = Pick<ServerRead<Pick<TicketDetail, 'comments'>>, 'data' | 'since'>;

export const sameWords = (a: Pick<SentMessage, 'content' | 'isPublic'>, b: Pick<SentMessage, 'content' | 'isPublic'>): boolean =>
  a.isPublic === b.isPublic && a.content.trim() === b.content.trim();

/** `comment` is what this person sent: same words, same readers, same files. */
const isSameMessage = (comment: TicketComment, sent: LostMessage): boolean =>
  comment.commentType === (sent.isPublic ? 'comment' : 'internal') && !comment.deleted
  && !!sent.userId && comment.userId === sent.userId && sameWords(comment, sent)
  && sent.attachmentIds.every(id => comment.attachments?.some(file => file.id === id));

export const wasStored = (sent: LostMessage, { data, since }: Conversation): boolean => !!data.comments?.some(comment =>
  !sent.before.has(comment.id) && since(comment.createdAt, sent.pressedAt) && isSameMessage(comment, sent));
