/** Time entry events. Nothing reads them, so nothing is stored: see `invoiceEvents.ts`. */
interface TimeEntryEventEnvelope {
  timeEntryId: string;
  partnerId: string;
  ticketId: string | null;
  actorUserId?: string | null;
}

export type TimeEntryEvent = TimeEntryEventEnvelope & (
  | { type: 'time_entry.created'; payload: { userId: string; durationMinutes: number | null; isBillable: boolean; source?: string } }
  | { type: 'time_entry.updated'; payload: { changed: string[] } }
  | { type: 'time_entry.deleted'; payload: { userId: string } }
  | { type: 'time_entry.approved'; payload: { ids: string[]; approvedBy: string } }
);

export async function emitTimeEntryEvent(_event: TimeEntryEvent): Promise<void> {}
