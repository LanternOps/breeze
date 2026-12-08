/** PostgreSQL varchar(255) counts Unicode code points. */
export function assistDisplayName(attested: string | null | undefined): string | null {
  const trimmed = attested?.trim();
  return trimmed ? Array.from(trimmed).slice(0, 255).join('') : null;
}

export function assistTicketActor(attested: string | null | undefined) {
  return { kind: 'system' as const, source: 'assist' as const, name: assistDisplayName(attested) ?? 'Breeze Assist' };
}
