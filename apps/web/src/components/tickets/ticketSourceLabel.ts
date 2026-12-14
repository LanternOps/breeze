export const TICKET_SOURCES = ['portal', 'email', 'alert', 'manual', 'api', 'ai', 'assist'] as const;

export function ticketSourceLabel(source: string, t: (key: string) => string): string {
  if (TICKET_SOURCES.some((known) => known === source)) {
    return t(/* i18n-dynamic */ `tickets:source.${source}`);
  }
  return source;
}
