export function requesterReplyDedupePrefix(ticketId: string): string {
  return `ticket:${ticketId}:reply:`;
}
