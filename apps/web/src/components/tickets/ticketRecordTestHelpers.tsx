// Shared by the suites of the ticket record: a ticket, and a window of one width.
import { vi } from 'vitest';
import type { TicketDetail } from './ticketConfig';

export const makeTicketDetail = (o: Partial<TicketDetail> = {}): TicketDetail => ({
  id: 'tk-1', internalNumber: 'T-1001', subject: 'Printer is down', status: 'open', priority: 'normal', source: 'portal',
  orgId: 'org-1', orgName: 'Acme Corp', deviceId: null, deviceHostname: null, assignedTo: null, assigneeName: null,
  categoryId: null, dueDate: null, tags: [], slaBreachedAt: null, firstResponseAt: null,
  createdAt: '2026-06-01T10:00:00.000Z', updatedAt: '2026-06-01T10:00:00.000Z', description: 'Error 49.',
  submittedBy: null, submitterName: 'Pat Smith', submitterEmail: 'pat@example.com', pendingReason: null, resolutionNote: null,
  resolvedAt: null, comments: [], alertLinks: [], ...o,
});

export const jsonResponse = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;

export function setViewport(wide: boolean): void {
  window.matchMedia = vi.fn((query: string) => ({
    matches: query.includes('min-width: 1024px') ? wide : false, media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}
