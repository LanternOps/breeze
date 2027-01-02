import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../services/invoiceService', () => ({
  deleteDraftInvoice: vi.fn(), issueInvoice: vi.fn(), voidInvoice: vi.fn(),
  getInvoiceTimeChanges: vi.fn(async () => []), takeOverTimeHours: vi.fn(),
  draftsWithSourceLines: vi.fn(), getInvoiceSourceChanges: vi.fn(async () => ({ lines: [], changes: [] })), takeOverSourceChanges: vi.fn(),
}));
vi.mock('../../services/invoiceListQuery', () => ({ countInvoices: vi.fn(), getInvoiceTotals: vi.fn() }));
vi.mock('../../services/invoiceStaffSend', () => ({ sendInsteadOfPass: vi.fn() }));
vi.mock('../../services/billingEnabled', () => ({ assertBillingEnabledForPartner: vi.fn() }));
vi.mock('../../services/billingEvidence', () => ({
  listInvoiceLineDevices: vi.fn(),
  INVOICE_LINE_DEVICES_DEFAULT_LIMIT: 100,
  INVOICE_LINE_DEVICES_MAX_LIMIT: 500,
}));
const gate = vi.hoisted(() => ({
  permGate: async (_c: any, next: any) => next(),
  grants: [{ resource: '*', action: '*' }] as { resource: string; action: string }[],
}));
vi.mock('../../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', { user: { id: 'u1' }, partnerId: 'p1', orgId: null, scope: 'partner', accessibleOrgIds: null });
    c.set('permissions', { permissions: gate.grants });
    await next();
  },
  requireScope: () => async (c: any, next: any) => gate.permGate(c, next),
  requirePermission: () => async (c: any, next: any) => gate.permGate(c, next),
  dbAccessContextFromAuth: () => ({ scope: 'partner', orgId: null, accessibleOrgIds: null }),
}));
// runBulkIsolated wraps each item in withDbAccessContext + runOutsideDbContext;
// stub both as passthroughs so the loop logic runs without a real DB connection.
vi.mock('../../db', () => ({
  db: {}, // read when the module that names an invoice's source is loaded
  withDbAccessContext: (_ctx: any, fn: any) => fn(),
  runOutsideDbContext: (fn: any) => fn(),
}));

// Per-item audits: assert the call, not the persistence path.
vi.mock('../../services/auditEvents', async (importActual) => ({
  ...(await importActual<typeof import('../../services/auditEvents')>()),
  writeRouteAudit: vi.fn(),
}));

import { invoiceRoutes } from './index';
import { writeRouteAudit } from '../../services/auditEvents';
import {
  deleteDraftInvoice, draftsWithSourceLines, getInvoiceSourceChanges, getInvoiceTimeChanges, issueInvoice, takeOverSourceChanges, takeOverTimeHours, voidInvoice,
} from '../../services/invoiceService';
import { InvoiceServiceError } from '../../services/invoiceTypes';
import { assertBillingEnabledForPartner } from '../../services/billingEnabled';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const ORG = '33333333-3333-3333-3333-333333333333';
function post(path: string, body: unknown) {
  return invoiceRoutes.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

describe('invoice bulk routes', () => {
  beforeEach(() => { vi.clearAllMocks(); gate.permGate = async (_c: any, next: any) => next(); });

  it.each([
    ['/bulk-delete', { ids: [A] }],
    ['/bulk-issue', { ids: [A] }],
    ['/bulk-void', { ids: [A], reason: 'dup' }],
  ])('%s answers 404 BILLING_DISABLED when billing is off, without touching any invoice', async (path, body) => {
    (assertBillingEnabledForPartner as any).mockImplementationOnce(async (_p: unknown, make: any) => { throw make('Not found', 404, 'BILLING_DISABLED'); });
    const res = await post(path, body);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found', code: 'BILLING_DISABLED' });
    expect(deleteDraftInvoice).not.toHaveBeenCalled();
    expect(issueInvoice).not.toHaveBeenCalled();
    expect(voidInvoice).not.toHaveBeenCalled();
  });

  it('bulk-delete deletes each draft', async () => {
    (deleteDraftInvoice as any).mockImplementation(async (id: string) => ({ id, orgId: ORG }));
    const res = await post('/bulk-delete', { ids: [A, B] });
    expect((await res.json()).data).toMatchObject({ succeeded: 2 });
    expect(deleteDraftInvoice).toHaveBeenCalledTimes(2);
    expect(writeRouteAudit).toHaveBeenCalledTimes(2);
    for (const id of [A, B]) {
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        orgId: ORG, action: 'invoice.delete', resourceType: 'invoice', resourceId: id,
      }));
    }
  });

  it('bulk-issue issues each invoice', async () => {
    (issueInvoice as any).mockResolvedValue({ id: A, orgId: ORG });
    const res = await post('/bulk-issue', { ids: [A] });
    expect((await res.json()).data).toMatchObject({ succeeded: 1 });
    expect(issueInvoice).toHaveBeenCalledWith(A, expect.anything(), { timeChanges: { kept: [], taken: [] } });
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG, action: 'invoice.issue', resourceType: 'invoice', resourceId: A,
    }));
  });

  it('bulk-void requires a reason and passes reissue:false', async () => {
    (voidInvoice as any).mockResolvedValue({ invoice: { id: A, orgId: ORG } });
    const noReason = await post('/bulk-void', { ids: [A] });
    expect(noReason.status).toBe(400);

    const ok = await post('/bulk-void', { ids: [A], reason: 'duplicate' });
    expect(ok.status).toBe(200);
    expect(voidInvoice).toHaveBeenCalledWith(A, 'duplicate', { reissue: false }, expect.anything());
    expect(writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG, action: 'invoice.void', resourceType: 'invoice', resourceId: A,
    }));
  });
});

describe('hours corrected since the draft was made', () => {
  const L1 = '44444444-4444-4444-8444-444444444444';
  const L2 = '55555555-5555-4555-8555-555555555555';
  const change = (lineId: string, over: object = {}) => ({ lineId, timeEntryId: `t-${lineId}`, description: 'Toner', workDate: null, lineQuantity: '1.50', lineTotal: '150.00', entryQuantity: '2.00', entryTotal: '200.00', ...over });
  const seen = (lineId: string, over: object = {}) => ({ lineId, lineQuantity: '1.50', lineTotal: '150.00', entryQuantity: '2.00', entryTotal: '200.00', ...over });
  const source = (lineId: string, over: object = {}) => ({
    lineId, kind: 'changed' as const, lineQuantity: '1.00', lineUnitPrice: '100.00', lineTotal: '100.00', sourceQuantity: '1.00', sourceUnitPrice: '50.00', sourceTotal: '50.00', ...over,
  });
  const refuses = (...ids: string[]) => vi.mocked(issueInvoice).mockImplementation(async (id: string) => {
    if (ids.includes(id)) throw new InvoiceServiceError('changed', 409, 'TIME_ENTRY_CHANGED');
    return { id, orgId: ORG } as never;
  });
  const changesOf = (map: Record<string, object[]>) => vi.mocked(getInvoiceTimeChanges).mockImplementation(async (id: string) => (map[id] ?? []) as never);
  beforeEach(() => {
    vi.clearAllMocks();
    gate.permGate = async (_c: any, next: any) => next();
    gate.grants = [{ resource: '*', action: '*' }];
    changesOf({});
    vi.mocked(issueInvoice).mockImplementation(async (id: string) => ({ id, orgId: ORG }) as never);
  });

  it('issues the other drafts, and leaves out and names the one nobody answered for', async () => {
    refuses(A);
    const { data } = await (await post('/bulk-issue', { ids: [A, B] })).json();
    expect(data).toEqual({ total: 2, succeeded: 1, skipped: 1, failed: 0, skippedReasons: { TIME_ENTRY_CHANGED: 1 }, leftOutForHours: [A], notIssued: [A], hoursTakenNotIssued: [] });
    // Without an answer the issue expects that nothing differs, and looks for itself under its lock.
    expect(vi.mocked(issueInvoice).mock.calls.map(([id, , opts]) => [id, opts])).toEqual([A, B].map((id) => [id, { timeChanges: { kept: [], taken: [] } }]));
  });

  it('issues with the hours and the amounts of the invoice when that was the answer', async () => {
    const { data } = await (await post('/bulk-issue', { ids: [A], timeChanges: [{ invoiceId: A, keep: [seen(L1)] }] })).json();
    expect(data).toMatchObject({ succeeded: 1, leftOutForHours: [], notIssued: [] });
    expect(issueInvoice).toHaveBeenCalledWith(A, expect.anything(), { timeChanges: { kept: [seen(L1)], taken: [] } });
    expect(takeOverTimeHours).not.toHaveBeenCalled();
  });

  it('takes the chosen lines over before it issues, and audits that', async () => {
    changesOf({ [A]: [change(L1), change(L2)] });
    vi.mocked(takeOverTimeHours).mockResolvedValue({ invoiceId: A, orgId: ORG, lines: [change(L1)] });
    const { data } = await (await post('/bulk-issue', { ids: [A], timeChanges: [{ invoiceId: A, take: [seen(L1)], keep: [seen(L2)] }] })).json();
    expect(data).toMatchObject({ succeeded: 1 });
    expect(takeOverTimeHours).toHaveBeenCalledWith(A, [seen(L1)], expect.anything());
    expect(vi.mocked(takeOverTimeHours).mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(issueInvoice).mock.invocationCallOrder[0]!);
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'invoice.time_lines.hours_taken_over', resourceId: A }));
    expect(issueInvoice).toHaveBeenCalledWith(A, expect.anything(), { timeChanges: { kept: [seen(L2)], taken: [seen(L1)] } });
  });

  it.each([
    ['the price of the line changed', [change(L1, { lineTotal: '165.00', entryTotal: '220.00' })]],
    ['the timesheet says something else by now', [change(L1, { entryQuantity: '2.50' })]],
    ['the line of the draft was edited meanwhile', [change(L1, { lineQuantity: '3.00' })]],
    ['another line differs by now', [change(L1), change(L2)]],
    ['the line no longer differs, so the draft may bill other hours than those that were kept', []],
  ])('takes no hours over and leaves the draft out when %s', async (_what, now) => {
    changesOf({ [A]: now });
    const { data } = await (await post('/bulk-issue', { ids: [A], timeChanges: [{ invoiceId: A, take: [seen(L1)] }] })).json();
    expect(data).toMatchObject({ succeeded: 0, leftOutForHours: [A], notIssued: [A] });
    expect(takeOverTimeHours).not.toHaveBeenCalled();
    expect(issueInvoice).not.toHaveBeenCalled();
  });

  it('a line to take over whose entry says what the invoice says again: left out, not issued', async () => {
    changesOf({ [A]: [change(L1)] });
    vi.mocked(takeOverTimeHours).mockRejectedValue(new InvoiceServiceError('changed', 409, 'TIME_ENTRY_CHANGED'));
    const { data } = await (await post('/bulk-issue', { ids: [A], timeChanges: [{ invoiceId: A, take: [seen(L1)] }] })).json();
    expect(data).toMatchObject({ succeeded: 0, leftOutForHours: [A] });
    expect(issueInvoice).not.toHaveBeenCalled();
  });

  it('says so when the hours were taken over and the issue was then refused, and keeps the audit entry', async () => {
    changesOf({ [A]: [change(L1)] });
    vi.mocked(takeOverTimeHours).mockResolvedValue({ invoiceId: A, orgId: ORG, lines: [change(L1)] });
    vi.mocked(issueInvoice).mockRejectedValue(new InvoiceServiceError('awaiting approval', 409, 'SOURCE_AWAITING_APPROVAL' as never));
    const { data } = await (await post('/bulk-issue', { ids: [A], timeChanges: [{ invoiceId: A, take: [seen(L1)] }] })).json();
    expect(data).toMatchObject({ succeeded: 0, skipped: 1, leftOutForHours: [], hoursTakenNotIssued: [A] });
    expect(vi.mocked(writeRouteAudit).mock.calls.map(([, entry]) => entry.action)).toEqual(['invoice.time_lines.hours_taken_over']);
  });

  it('a correction in the moment of the issue leaves the draft out; nothing is issued with changed hours', async () => {
    refuses(A);
    const { data } = await (await post('/bulk-issue', { ids: [A], timeChanges: [{ invoiceId: A, keep: [seen(L1)] }] })).json();
    expect(data).toMatchObject({ succeeded: 0, leftOutForHours: [A], notIssued: [A] });
    expect(data).not.toHaveProperty('hoursChangedWhileIssuing');
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('names every invoice that was not issued, whatever the reason', async () => {
    vi.mocked(issueInvoice).mockImplementation(async (id: string) => {
      if (id === A) throw new InvoiceServiceError('not a draft', 409, 'NOT_A_DRAFT');
      if (id === ORG) throw new Error('boom');
      return { id, orgId: ORG } as never;
    });
    const { data } = await (await post('/bulk-issue', { ids: [A, B, ORG] })).json();
    expect(data).toMatchObject({ succeeded: 1, skipped: 1, failed: 1, leftOutForHours: [], notIssued: [A, ORG] });
  });

  it('an answer without the amounts that were shown is refused', async () => {
    const { lineTotal: _l, entryTotal: _e, ...hoursOnly } = seen(L1);
    expect((await post('/bulk-issue', { ids: [A], timeChanges: [{ invoiceId: A, keep: [hoursOnly] }] })).status).toBe(400);
  });

  it('taking hours over needs the permission to edit invoices, and then nothing is issued', async () => {
    gate.grants = [{ resource: 'invoices', action: 'send' }];
    changesOf({ [A]: [change(L1)] });
    expect((await post('/bulk-issue', { ids: [A, B], timeChanges: [{ invoiceId: A, take: [seen(L1)] }] })).status).toBe(403);
    expect(issueInvoice).not.toHaveBeenCalled();
    expect((await post('/bulk-issue', { ids: [A], timeChanges: [{ invoiceId: A, keep: [seen(L1)] }] })).status).toBe(200);
  });

  it('refuses a line with two answers, two answers for one draft, and an answer for another invoice', async () => {
    for (const timeChanges of [[{ invoiceId: A, take: [seen(L1)], keep: [seen(L1)] }], [{ invoiceId: A, keep: [seen(L1)] }, { invoiceId: A, keep: [] }], [{ invoiceId: B, keep: [seen(L1)] }]]) {
      expect((await post('/bulk-issue', { ids: [A], timeChanges })).status).toBe(400);
    }
  });

  describe('the answer to everything that differs', () => {
    const answer = (take: object[], keep: object[]) => ({ ids: [A], timeChanges: [{ invoiceId: A, changes: { take, keep } }] });
    const nowDiffers = (...changes: object[]) => vi.mocked(getInvoiceSourceChanges).mockResolvedValue({ lines: [], changes } as never);

    it('a draft in which nothing differed is issued only when that is still so', async () => {
      await post('/bulk-issue', answer([], []));
      expect(issueInvoice).toHaveBeenCalledWith(A, expect.anything(), { sourceChanges: { kept: [], taken: [] } });
      expect(takeOverSourceChanges).not.toHaveBeenCalled();
    });

    it('takes over, audits from what to what, then issues with the whole answer', async () => {
      nowDiffers(source(L1), source(L2));
      vi.mocked(takeOverSourceChanges).mockResolvedValue({ invoiceId: A, orgId: ORG, changes: [source(L1)] } as never);
      const { data } = await (await post('/bulk-issue', answer([source(L1)], [source(L2)]))).json();
      expect(data).toMatchObject({ succeeded: 1 });
      expect(vi.mocked(takeOverSourceChanges).mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(issueInvoice).mock.invocationCallOrder[0]!);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'invoice.source_lines.taken_over', resourceId: A,
        details: { bulk: true, lines: [{ lineId: L1, kind: 'changed', from: { quantity: '1.00', unitPrice: '100.00', total: '100.00' }, to: { quantity: '1.00', unitPrice: '50.00', total: '50.00' } }] },
      }));
      expect(issueInvoice).toHaveBeenCalledWith(A, expect.anything(), { sourceChanges: { kept: [source(L2)], taken: [source(L1)] } });
    });

    it.each([
      ['another price', [source(L1, { sourceUnitPrice: '40.00', sourceTotal: '40.00' })]],
      ['written off by now', [source(L1, { kind: 'not_billable', sourceQuantity: null, sourceUnitPrice: null, sourceTotal: null })]],
      ['one more line', [source(L1), source(L2)]],
      ['nothing differs any more', []],
    ])('takes nothing over and leaves the draft out: %s', async (_what, now) => {
      nowDiffers(...now);
      const { data } = await (await post('/bulk-issue', answer([source(L1)], []))).json();
      expect(data).toMatchObject({ succeeded: 0, leftOutForHours: [A], notIssued: [A] });
      expect(takeOverSourceChanges).not.toHaveBeenCalled();
      expect(issueInvoice).not.toHaveBeenCalled();
    });

    it('needs the permission to edit invoices to take over, and refuses a line with two answers', async () => {
      expect((await post('/bulk-issue', answer([source(L1)], [source(L1)]))).status).toBe(400);
      gate.grants = [{ resource: 'invoices', action: 'send' }];
      expect((await post('/bulk-issue', answer([source(L1)], []))).status).toBe(403);
      expect(issueInvoice).not.toHaveBeenCalled();
    });
  });

  describe('GET /bulk-time-changes', () => {
    it('answers in one request for the ticked ids, with the drafts that differ only', async () => {
      vi.mocked(draftsWithSourceLines).mockResolvedValue([A, B, ORG]);
      vi.mocked(getInvoiceSourceChanges).mockImplementation(async (id: string) => (
        id === B ? { lines: [change(L1)], changes: [source(L1)] } : id === ORG ? { lines: [], changes: [source(L2)] } : { lines: [], changes: [] }) as never);
      const res = await invoiceRoutes.request(`/bulk-time-changes?ids=${A},${B},${ORG}`);
      expect(res.status).toBe(200);
      // `data` is what an older page reads: the hours, and no draft that differs in something else only.
      expect(await res.json()).toEqual({
        data: [{ invoiceId: B, lines: [change(L1)] }],
        changes: [{ invoiceId: B, changes: [source(L1)] }, { invoiceId: ORG, changes: [source(L2)] }],
      });
      expect(draftsWithSourceLines).toHaveBeenCalledWith([A, B, ORG], expect.objectContaining({ partnerId: 'p1' }));
      expect(getInvoiceSourceChanges).toHaveBeenCalledTimes(3);
    });
    it('leaves out a draft whose organization has billing off, and answers for the others', async () => {
      vi.mocked(draftsWithSourceLines).mockResolvedValue([A, B]);
      vi.mocked(getInvoiceSourceChanges).mockImplementation(async (id: string) => {
        if (id === A) throw new InvoiceServiceError('Not found', 404, 'BILLING_DISABLED');
        return { lines: [change(L1)], changes: [source(L1)] } as never;
      });
      const res = await invoiceRoutes.request(`/bulk-time-changes?ids=${A},${B}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: [{ invoiceId: B, lines: [change(L1)] }], changes: [{ invoiceId: B, changes: [source(L1)] }] });
    });
    it('fails as a whole for any other reason', async () => {
      vi.mocked(draftsWithSourceLines).mockResolvedValue([A, B]);
      vi.mocked(getInvoiceSourceChanges).mockRejectedValue(new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND'));
      expect((await invoiceRoutes.request(`/bulk-time-changes?ids=${A},${B}`)).status).toBe(404);
    });
    it('is limited as the bulk is', async () => {
      const ids = (n: number) => Array.from({ length: n }, () => A).join(',');
      vi.mocked(draftsWithSourceLines).mockResolvedValue([]);
      expect((await invoiceRoutes.request(`/bulk-time-changes?ids=${ids(50)}`)).status).toBe(200);
      for (const bad of [ids(51), '', 'nope']) expect((await invoiceRoutes.request(`/bulk-time-changes?ids=${bad}`)).status).toBe(400);
    });
  });
});
