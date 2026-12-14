import type { TicketComment, TicketDetail } from '../../services/tickets';

export function openingLine(ticket: Pick<TicketDetail, 'assist'>): string | null {
  const starter = ticket.assist?.startedBy;
  return starter ? `${starter.name.trim() || 'IT'} started this request` : null;
}

export function channelLabel(channel: TicketComment['channel']): string | null {
  switch (channel) {
    case 'assist': return 'Breeze Assist';
    case 'email': return 'Email';
    case 'portal': return 'Portal';
    default: return null;
  }
}

function compactTime(elapsedMs: number): string {
  const minutes = Math.floor(elapsedMs / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 7 ? `${days}d` : `${Math.floor(days / 7)}w`;
}

export function commentMeta(comment: TicketComment, now: number): string {
  const time = compactTime(now - Date.parse(comment.createdAt));
  return [comment.authorName, channelLabel(comment.channel), time].filter(Boolean).join(' · ');
}

export const takeoverConfirmation = {
  message: 'The other technician will leave live and keep their draft.',
  cancel: 'Cancel',
};
