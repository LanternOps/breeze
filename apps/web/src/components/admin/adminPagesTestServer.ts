/** A server and its records for the suites over the admin pages' windows. */
import { act, fireEvent, screen, within } from '@testing-library/react';
import type { Mock } from 'vitest';

export const answer = (body: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
/** As the browser answers it: reading the body of a 204 throws. */
export const noContent = (): Response =>
  ({ ok: true, status: 204, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } }) as unknown as Response;

export const deletionUrl = '/admin/account-deletion-requests/req%2F1';
export const deletionRequest = {
  requestId: 'req/1',
  status: 'pending',
  requestedAt: '2026-12-01T10:00:00Z',
  processBy: '2026-12-31T10:00:00Z',
  processedAt: null,
  processedBy: null,
  reason: 'Leaving',
  adminNote: null,
  orgId: null,
  user: { id: 'user-1', email: 'person@example.com', name: 'Example Person', joinedAt: null },
};
export const killState = { killed: false, epoch: 4, reason: null, updatedBy: null, updatedByName: null, updatedByEmail: null, updatedAt: '2026-12-01T10:00:00Z' };
export const price = { providerModel: 'vendor/model', inputCentsPerM: 1, outputCentsPerM: 2, cacheReadCentsPerM: 3, cacheWriteCentsPerM: 4 };
export const provider = {
  entryId: 'entry-1', slug: 'example', name: 'Example AI', status: 'listed', activeRevisionId: 'rev-1', notes: null, createdAt: '2026-08-01T00:00:00Z',
  revisions: [{
    revisionId: 'rev-1', revision: 1, baseUrl: 'https://ai.example.com', authMode: 'x-api-key', modelMap: { 'model-a': price }, dataNote: null,
    createdAt: '2026-08-01T00:00:00Z', verifiedModels: [], verifications: [],
  }],
};
export const connectedApp = { clientId: 'client/1', displayName: 'Example App', activeUserCount: 2, totalUserCount: 3, clientCreatedAt: '2026-08-01T00:00:00Z', lastUsedAt: null, block: null };
export const blockedApp = { ...connectedApp, block: { blockedAt: '2026-12-01T10:00:00Z', blockedUntil: null, blockedReason: null } };
export const phone = {
  id: 'device/1', deviceId: 'install-1', platform: 'ios', model: 'Example Phone', osVersion: null, appVersion: null, lastActiveAt: null,
  status: 'active', blockedAt: null, blockedReason: null, createdAt: '2026-08-01T00:00:00Z',
};
export const catalogEntry = {
  id: 'app-1', source: 'third_party', packageId: 'Example.App', vendor: 'Example', friendlyName: 'Example App', category: 'application',
  defaultSeverity: 'low', breezeTested: true, lastTestedAt: null, lastTestedVersion: '1.0', lastTestedResult: null, notes: 'Note', homepageUrl: 'https://example.com',
};
export const partner = {
  id: 'partner/1', name: 'Example MSP', slug: 'example', plan: 'starter', status: 'active', trustState: 'restricted', trustReason: null,
  trustChangedAt: null, trustReviewRequestedAt: null, createdAt: '2026-08-01T00:00:00Z', signupIp: null, signupIpClass: 'unknown', signupIpAsn: null, deviceCount: 0,
  fraudFlagRestore: {
    previousTrustState: 'trusted', restrictedAt: '2026-12-01T10:00:00Z',
    flags: [{ id: 'f1', kind: 'k', stripeObjectId: 'o1', outcome: 'restricted' }, { id: 'f2', kind: 'k', stripeObjectId: 'o2', outcome: 'restricted' }],
  },
};
export const wispPartner = (over: Record<string, unknown> = {}) => ({
  partnerId: 'p/1', partnerName: 'Acme MSP', plan: 'pro', activeGrants: 31, pausedGrants: { budget_exhausted: 2, grantor_suspended: 1 },
  assessmentsToday: 7, specialistRequestsToday: 4, openConcerns: 5, budgetExhaustedGrantsToday: 2, ...over,
});
export const wispGrant = (over: Record<string, unknown> = {}) => ({
  id: 'g1', orgId: null, grantorUserId: 'aaaaaaaa-0000-4000-8000-000000000000', grantorName: 'Ada Lovelace', status: 'active', pausedReason: null,
  expiresAt: '2027-03-01T00:00:00.000Z', budgetCentsPerDay: 500, floorTickMinutes: 15, currentRevisionId: 'r1', assessmentsToday: 3, ...over,
});
export const sendingDomain = (over: Record<string, unknown> = {}) => ({
  id: 'd1', partnerId: 'p1', partnerName: 'Acme MSP', domain: 'mail.acme.test',
  provider: 'resend', status: 'verified', statusReason: null, providerManaged: true,
  verifiedAt: '2026-09-01T00:00:00.000Z', createdAt: '2026-08-01T00:00:00.000Z', lastSendError: null, lastSendErrorAt: null,
  metrics: { windowDays: 7, messages: 1000, delivered: 900, bounced: 90, complained: 4, failed: 10, suppressed: 0, bounceRate: 0.09 },
  ...over,
});

/** What the pages read, by address. */
export const READS: Record<string, unknown> = {
  [deletionUrl]: deletionRequest,
  '/admin/ai-kill-state': { data: killState },
  '/admin/llm-provider-catalog': [provider],
  '/admin/ai-models': { models: [{ modelId: 'model-a', lifecycle: 'available' }] },
  '/admin/orgs/org%201/oauth-clients': { clients: [connectedApp] },
  '/admin/users/user%2F1/mobile-devices': { devices: [phone] },
  '/users/user%2F1': { id: 'user/1', name: 'Example Person', email: 'person@example.com' },
  '/third-party-catalog': { items: [catalogEntry], total: 1 },
  '/admin/trust/queue': { partners: [partner], nextCursor: null },
};

/** Reads get `READS` (or what `over` says); every write gets `written`. */
export function serve(fetchMock: Mock, over: Record<string, unknown> = {}, written: () => Response | Promise<Response> = () => answer({ success: true })) {
  const reads = { ...READS, ...over };
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') return written();
    const path = Object.keys(reads).sort((a, b) => b.length - a.length).find((key) => url.startsWith(key));
    if (!path) throw new Error(`Unexpected read: ${url}`);
    return answer(reads[path]);
  });
}

export const writesOf = (fetchMock: Mock) => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method);

export interface HeldRead { url: string; answer: (body: unknown, status?: number) => void; fail: () => void }

/** From here on every read whose address starts with `address` waits in the list this returns, until the test answers it. */
export function hold(fetchMock: Mock, address: string): HeldRead[] {
  const before = fetchMock.getMockImplementation()!;
  const held: HeldRead[] = [];
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if ((init?.method && init.method !== 'GET') || !url.startsWith(address)) return before(url, init);
    return new Promise<Response>((resolve, reject) => {
      held.push({ url, answer: (body, status) => resolve(answer(body, status)), fail: () => reject(new TypeError('Failed to fetch')) });
    });
  });
  return held;
}

/** The row of a shared list's table. The phone cards hold the same cells, so look a cell up in its row. */
export const listRow = (list: string, id: string) => screen.findByTestId(`${list}-table-row-${id}`);

/** The control of a row's action: its button, or the entry of its menu, which is then open. */
export async function rowAction(list: string, id: string, action: string): Promise<HTMLElement> {
  const row = await listRow(list, id);
  const inline = within(row).queryByTestId(`${list}-inline-${action}-${id}`);
  if (inline) return inline;
  fireEvent.click(within(row).getByTestId(`${list}-menu-${id}`));
  return screen.findByTestId(`${list}-action-${action}-${id}`);
}

/** Presses it; the list runs an action a moment after the press. */
export async function pressRowAction(list: string, id: string, action: string): Promise<void> {
  const control = await rowAction(list, id, action);
  await act(async () => { fireEvent.click(control); });
}
