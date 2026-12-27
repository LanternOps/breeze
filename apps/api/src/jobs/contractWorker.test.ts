import { describe, it, expect, vi, beforeEach } from 'vitest';

// Multi-currency wave 3 (#3775): the billing sweep must surface every
// price-book gap generateDueInvoice reports — one structured warning per gap —
// so "billed at the contract snapshot" is never silent. Service + queue layers
// are mocked; only the sweep's wiring is under test.
const { generateDueInvoiceMock, issueInvoiceMock, sendInvoiceEmailMock, captureExceptionMock } = vi.hoisted(() => ({
  generateDueInvoiceMock: vi.fn(),
  issueInvoiceMock: vi.fn(),
  sendInvoiceEmailMock: vi.fn(),
  captureExceptionMock: vi.fn(),
}));
vi.mock('../services/contractService', () => ({ generateDueInvoice: generateDueInvoiceMock }));
vi.mock('../services/contractRenewal', () => ({ runContractRenewalSweep: vi.fn() }));
vi.mock('../services/contractHourBlockClose', () => ({
  runHourBlockCloseOutSweep: vi.fn().mockResolvedValue({ contracts: 0, closes: 0, errors: 0 }),
}));
vi.mock('../services/contractHourBlockAlerts', () => ({
  runHourBlockAlertSweep: vi.fn().mockResolvedValue({ lines: 0, crossed: 0, notified: 0, skippedBacklog: 0, errors: 0 }),
}));
vi.mock('../services/invoiceService', () => ({ issueInvoice: issueInvoiceMock }));
vi.mock('../services/invoicePdf', () => ({ sendInvoiceEmail: sendInvoiceEmailMock }));
vi.mock('../services/sentry', () => ({ captureException: captureExceptionMock }));
vi.mock('../services/redis', () => ({ getBullMQConnection: () => ({}) }));
const { queueMock } = vi.hoisted(() => ({ queueMock: {
  add: vi.fn(), getRepeatableJobs: vi.fn(), removeRepeatableByKey: vi.fn(),
} }));
vi.mock('bullmq', () => ({ Queue: class { constructor() { return queueMock; } }, Worker: class {}, Job: class {} }));

vi.mock('../services/partnerCalendarDay', () => ({ partnersBehindUtcDay: vi.fn().mockResolvedValue([]) }));

// The due-contract select resolves to whatever `dueRows` holds.
const { dueRows } = vi.hoisted(() => ({ dueRows: [] as Array<{ id: string; orgId?: string }> }));
vi.mock('../db', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'from', 'where']) chain[m] = vi.fn(() => chain);
  (chain as { then: unknown }).then = (resolve: (v: unknown) => unknown) => Promise.resolve(dueRows).then(resolve);
  return {
    db: chain,
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
  };
});

import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Mock } from 'vitest';
import { db } from '../db';
import { runBillingSweepJob, runContractBillingSweep, runHeldBackBillingJob, scheduleContractJobs } from './contractWorker';
import { runContractRenewalSweep } from '../services/contractRenewal';
import { runHourBlockCloseOutSweep } from '../services/contractHourBlockClose';
import { runHourBlockAlertSweep } from '../services/contractHourBlockAlerts';
import { partnersBehindUtcDay } from '../services/partnerCalendarDay';

const ACTOR = { userId: null, partnerId: 'p1', accessibleOrgIds: ['org1'] } as const;

describe('runContractBillingSweep price-book gap logging (#3775)', () => {
  beforeEach(() => { vi.clearAllMocks(); dueRows.length = 0; });

  it('logs one structured console.warn per gap and still counts the contract as billed', async () => {
    dueRows.push({ id: 'c1' });
    generateDueInvoiceMock.mockResolvedValue({
      generated: true, invoiceId: 'inv1', autoIssue: false, actor: { userId: null, partnerId: 'p1', accessibleOrgIds: ['org1'] },
      priceBookGaps: [
        { contractLineId: 'cl-1', catalogItemId: 'cat-1', itemName: 'Managed endpoint', currencyCode: 'EUR' },
        { contractLineId: 'cl-2', catalogItemId: 'cat-2', itemName: 'Backup', currencyCode: 'EUR' },
      ],
      uncoveredDevices: null,
      overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await runContractBillingSweep(new Date('2026-07-01T06:00:00Z'));
      expect(res).toEqual({ billed: 1, failed: 0, deferred: 0 });
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenNthCalledWith(1, expect.stringContaining('price-book gap'), 'c1', 'cl-1', 'cat-1', 'EUR');
      expect(warn).toHaveBeenNthCalledWith(2, expect.stringContaining('price-book gap'), 'c1', 'cl-2', 'cat-2', 'EUR');
      expect(captureExceptionMock).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('logs nothing when there are no gaps', async () => {
    dueRows.push({ id: 'c1' });
    generateDueInvoiceMock.mockResolvedValue({ generated: true, invoiceId: 'inv1', autoIssue: false, priceBookGaps: [], uncoveredDevices: null, overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runContractBillingSweep(new Date('2026-07-01T06:00:00Z'));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('logs one structured warning when generated billing leaves devices uncovered', async () => {
    dueRows.push({ id: 'c1' });
    const uncovered = { total: 3, byRole: { unknown: 2, printer: 1 } };
    generateDueInvoiceMock.mockResolvedValue({ generated: true, invoiceId: 'inv1', autoIssue: false, priceBookGaps: [], uncoveredDevices: uncovered, overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runContractBillingSweep(new Date('2026-07-01T06:00:00Z'));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('uncovered devices'), 'c1', 3, JSON.stringify(uncovered.byRole));
    } finally {
      warn.mockRestore();
    }
  });

  it('logs both price-book and uncovered-device warnings when both apply', async () => {
    dueRows.push({ id: 'c1' });
    const uncovered = { total: 3, byRole: { unknown: 2, printer: 1 } };
    generateDueInvoiceMock.mockResolvedValue({
      generated: true, invoiceId: 'inv1', autoIssue: false,
      priceBookGaps: [{ contractLineId: 'cl-1', catalogItemId: 'cat-1', itemName: 'Managed endpoint', currencyCode: 'EUR' }],
      uncoveredDevices: uncovered,
      overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runContractBillingSweep(new Date('2026-07-01T06:00:00Z'));
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenNthCalledWith(1, expect.stringContaining('price-book gap'), 'c1', 'cl-1', 'cat-1', 'EUR');
      expect(warn).toHaveBeenNthCalledWith(2, expect.stringContaining('uncovered devices'), 'c1', 3, JSON.stringify(uncovered.byRole));
    } finally {
      warn.mockRestore();
    }
  });

  it('does not log an uncovered-device warning when the uncovered total is zero', async () => {
    dueRows.push({ id: 'c1' });
    generateDueInvoiceMock.mockResolvedValue({
      generated: true, invoiceId: 'inv1', autoIssue: false, priceBookGaps: [],
      uncoveredDevices: { total: 0, byRole: {} },
      overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runContractBillingSweep(new Date('2026-07-01T06:00:00Z'));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('a GROUP_EVALUATION_FAILED contract is logged and reported, and the next contract still generates', async () => {
    dueRows.push({ id: 'c1' }, { id: 'c2' });
    generateDueInvoiceMock
      .mockRejectedValueOnce(Object.assign(new Error('group failed'), { code: 'GROUP_EVALUATION_FAILED' }))
      .mockResolvedValueOnce({ generated: true, invoiceId: 'inv2', autoIssue: false, priceBookGaps: [], uncoveredDevices: null, overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const summary = await runContractBillingSweep(new Date('2026-07-01T06:00:00Z'));
      expect(generateDueInvoiceMock).toHaveBeenCalledTimes(2);
      expect(err).toHaveBeenCalledWith('[ContractWorker] generation failed', 'contractId=c1', 'group failed');
      expect(summary).toMatchObject({ billed: 1, failed: 1 });
    } finally {
      err.mockRestore();
    }
  });

  it('a SITE_DELETED contract is rolled back, reported, and the next contract still generates', async () => {
    dueRows.push({ id: 'c1' }, { id: 'c2' });
    const siteDeleted = Object.assign(new Error('site deleted'), { code: 'SITE_DELETED' });
    generateDueInvoiceMock
      .mockRejectedValueOnce(siteDeleted)
      .mockResolvedValueOnce({ generated: true, invoiceId: 'inv2', autoIssue: false, priceBookGaps: [], uncoveredDevices: null, overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const summary = await runContractBillingSweep(new Date('2026-07-01T06:00:00Z'));
      expect(generateDueInvoiceMock).toHaveBeenCalledTimes(2);
      expect(err).toHaveBeenCalledWith('[ContractWorker] generation failed', 'contractId=c1', 'site deleted');
      expect(captureExceptionMock).toHaveBeenCalledWith(siteDeleted);
      expect(summary).toEqual({ billed: 1, failed: 1, deferred: 0 });
    } finally {
      err.mockRestore();
    }
  });

  it('warns on a capped block-hours backlog and on foreign-currency hours, not on a clean close (#8181)', async () => {
    dueRows.push({ id: 'c1', orgId: 'org1' });
    const close = {
      contractLineId: 'cl-hb', description: 'Support hours', periodStart: '2026-06-01', periodEnd: '2026-07-01',
      includedHours: 10, carriedInHours: 0, consumedHours: 4, overageHours: 0, carriedOutHours: 0,
      foreignCurrencyHours: 0, entryCount: 2, overageInvoiceLineId: null, closeSource: 'billing_run' as const,
    };
    generateDueInvoiceMock.mockResolvedValue({
      generated: true, invoiceId: 'inv1', autoIssue: false,
      actor: { userId: null, partnerId: 'p1', accessibleOrgIds: ['org1'] },
      priceBookGaps: [], uncoveredDevices: null, overages: [],
      hourBlockCloses: [close, { ...close, periodStart: '2026-05-01', foreignCurrencyHours: 1.5 }],
      hourBlockCloseTruncated: true,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await runContractBillingSweep(new Date('2026-07-01T06:00:00Z'));
      expect(res).toEqual({ billed: 1, failed: 0, deferred: 0 });
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('close backlog capped'), 'c1');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('foreign-currency'), 'c1', 'cl-hb', '2026-05-01', 1.5);
    } finally { warn.mockRestore(); }
  });

  it('warns once per FLAGGED overage and never for a billed one (#3205 W04)', async () => {
    dueRows.push({ id: 'c1', orgId: 'org1' });
    generateDueInvoiceMock.mockResolvedValue({
      generated: true, invoiceId: 'inv1', autoIssue: false,
      actor: { userId: null, partnerId: 'p1', accessibleOrgIds: ['org1'] },
      priceBookGaps: [], uncoveredDevices: null,
      overages: [
        { contractLineId: 'cl-1', invoiceLineId: null, description: 'SECRET-TOKEN-123', counted: 30, included: 25, overage: 5, mode: 'flag' },
        { contractLineId: 'cl-2', description: 'Servers', counted: 12, included: 10, overage: 2, mode: 'bill' },
      ],
      hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await runContractBillingSweep(new Date('2026-07-01T06:00:00Z'));
      expect(res).toEqual({ billed: 1, failed: 0, deferred: 0 });
      // Billed overage is on the invoice — that is not silence, so no warning.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('flagged overage'), 'c1', 'org1', 'cl-1', 30, 25, 5, 'flag',
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET-TOKEN-123');
    } finally { warn.mockRestore(); }
  });

  it('an empty overages array warns nothing and leaves the other warnings intact', async () => {
    dueRows.push({ id: 'c1' });
    generateDueInvoiceMock.mockResolvedValue({
      generated: true, invoiceId: 'inv1', autoIssue: false,
      actor: { userId: null, partnerId: 'p1', accessibleOrgIds: ['org1'] },
      priceBookGaps: [], uncoveredDevices: { total: 2, byRole: { unknown: 2 } }, overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runContractBillingSweep(new Date('2026-07-01T06:00:00Z'));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('uncovered devices'), 'c1', 2, '{"unknown":2}');
    } finally { warn.mockRestore(); }
  });

  it('#3205 W07: a contract whose evidence insert throws rolls that contract back and the sweep continues', async () => {
    dueRows.push({ id: 'c1' }, { id: 'c2' });
    generateDueInvoiceMock
      .mockRejectedValueOnce(new Error('evidence insert failed'))
      .mockResolvedValueOnce({ generated: true, invoiceId: 'inv-2', autoIssue: false, actor: ACTOR, priceBookGaps: [], uncoveredDevices: null, overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await runContractBillingSweep(new Date('2026-07-01T00:00:00Z'));
      expect(res).toMatchObject({ billed: 1, failed: 1 });
      expect(generateDueInvoiceMock).toHaveBeenCalledTimes(2);
    } finally {
      err.mockRestore();
    }
  });
});

/**
 * Settings consolidation W06 (#6229): contract auto-issue computes NO due date of
 * its own — it delegates to issueInvoice, which resolves the org payment-terms
 * override (resolveInvoiceTermsDays). Pinning the delegation means a future
 * "fast path" that stamps status/dueDate directly fails here.
 */
describe('runContractBillingSweep auto-issue delegates to issueInvoice (#6229)', () => {
  beforeEach(() => { vi.clearAllMocks(); dueRows.length = 0; });

  it('issues the generated draft through issueInvoice with the generation actor', async () => {
    dueRows.push({ id: 'c1' });
    generateDueInvoiceMock.mockResolvedValue({
      generated: true, invoiceId: 'inv1', autoIssue: true, actor: ACTOR,
      priceBookGaps: [], uncoveredDevices: null, overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    issueInvoiceMock.mockResolvedValue({ id: 'inv1', status: 'sent' });
    await runContractBillingSweep(new Date('2026-07-01T06:00:00Z'));
    expect(issueInvoiceMock).toHaveBeenCalledTimes(1);
    expect(issueInvoiceMock).toHaveBeenCalledWith('inv1', ACTOR);
    expect(sendInvoiceEmailMock).toHaveBeenCalledTimes(1);
    expect(sendInvoiceEmailMock).toHaveBeenCalledWith('inv1', ACTOR);
    expect(issueInvoiceMock.mock.invocationCallOrder[0]).toBeLessThan(sendInvoiceEmailMock.mock.invocationCallOrder[0]!);
  });

  it('does not issue when the contract is not auto-issue', async () => {
    dueRows.push({ id: 'c1' });
    generateDueInvoiceMock.mockResolvedValue({
      generated: true, invoiceId: 'inv1', autoIssue: false, actor: ACTOR,
      priceBookGaps: [], uncoveredDevices: null, overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    await runContractBillingSweep(new Date('2026-07-01T06:00:00Z'));
    expect(issueInvoiceMock).not.toHaveBeenCalled();
  });
});

// ── billing sweep tenant scope (org-lifecycle Wave 4 review fix C-A.2) ──────
// Structurally identical to the overdue/renewal sweeps: fleet-wide select
// under a system context, so an ARCHIVED tenant would keep generating (and
// auto-issuing + emailing) invoices from inside its purge countdown.
describe('runContractBillingSweep tenant scope', () => {
  const dialect = new PgDialect();

  beforeEach(() => { vi.clearAllMocks(); dueRows.length = 0; });

  it('restricts the due-contract select to automation-eligible orgs (compiled SQL)', async () => {
    await runContractBillingSweep(new Date('2026-08-26T06:00:00Z'));

    const whereArg = (db as unknown as { where: Mock }).where.mock.calls[0]![0] as SQL;
    const { sql, params } = dialect.sqlToQuery(whereArg);
    expect(sql).toContain('automation_eligible_org.id = "contracts"."org_id"');
    expect(params).not.toContain('archived');
    expect(params).not.toContain('purging');
    expect(params).not.toContain('merging');
    // Pre-existing predicates survive alongside it.
    expect(sql).toContain('"contracts"."next_billing_at" <=');
  });
});

// BRZ-8807: a partner with billing off is never selected, and a flag that flips
// off mid-sweep is a deferral, not a failure.
describe('runContractBillingSweep billing-disabled gate (BRZ-8807)', () => {
  const dialect = new PgDialect();
  const disabled = () => Object.assign(new Error('Not found'), { code: 'BILLING_DISABLED' });

  beforeEach(() => { vi.clearAllMocks(); dueRows.length = 0; });

  it('excludes contracts of billing-off partners in the due select (compiled SQL)', async () => {
    await runContractBillingSweep(new Date('2026-08-26T06:00:00Z'));
    const whereArg = (db as unknown as { where: Mock }).where.mock.calls[0]![0] as SQL;
    const { sql } = dialect.sqlToQuery(whereArg);
    expect(sql).toContain('billing_gate_partner.billing_enabled = false');
    expect(sql).toContain('billing_gate_org.id = "contracts"."org_id"');
    expect(sql).toContain('automation_eligible_org.id = "contracts"."org_id"');
  });

  it('BILLING_DISABLED from generateDueInvoice is neither reported nor counted as failed', async () => {
    dueRows.push({ id: 'c1', orgId: 'org1' });
    generateDueInvoiceMock.mockRejectedValue(disabled());
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await runContractBillingSweep(new Date('2026-08-26T06:00:00Z'));
      expect(res).toEqual({ billed: 0, failed: 0, deferred: 0 });
      expect(captureExceptionMock).not.toHaveBeenCalled();
    } finally { err.mockRestore(); }
  });

  it('a different error still counts as failed and is reported', async () => {
    dueRows.push({ id: 'c1', orgId: 'org1' });
    generateDueInvoiceMock.mockRejectedValue(new Error('boom'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await runContractBillingSweep(new Date('2026-08-26T06:00:00Z'));
      expect(res.failed).toBe(1);
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    } finally { err.mockRestore(); }
  });

  it('BILLING_DISABLED from the post-commit issue is not reported; another error is', async () => {
    dueRows.push({ id: 'c1', orgId: 'org1' });
    generateDueInvoiceMock.mockResolvedValue({
      generated: true, invoiceId: 'inv1', autoIssue: true, actor: ACTOR,
      priceBookGaps: [], uncoveredDevices: null, overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      issueInvoiceMock.mockRejectedValueOnce(disabled());
      const res = await runContractBillingSweep(new Date('2026-08-26T06:00:00Z'));
      expect(res).toEqual({ billed: 1, failed: 0, deferred: 0 });
      expect(captureExceptionMock).not.toHaveBeenCalled();

      issueInvoiceMock.mockRejectedValueOnce(new Error('smtp down'));
      await runContractBillingSweep(new Date('2026-08-26T06:00:00Z'));
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    } finally { err.mockRestore(); }
  });
});

describe('billing-sweep job ordering (#8181)', () => {
  beforeEach(() => { dueRows.length = 0; vi.clearAllMocks(); });

  it('runs renewal, then billing, then the block-hours close-out, with the same asOf', async () => {
    dueRows.push({ id: 'c1', orgId: 'org1' });
    generateDueInvoiceMock.mockResolvedValue({
      generated: false, autoIssue: false, skipped: 'not_due', priceBookGaps: [], uncoveredDevices: null,
      overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    const asOf = new Date('2026-08-02T06:00:00Z');
    const res = await runBillingSweepJob(asOf);
    expect(res).toEqual({ billed: 0, failed: 0, deferred: 0 });
    const renewal = (runContractRenewalSweep as Mock).mock.invocationCallOrder[0]!;
    const billing = generateDueInvoiceMock.mock.invocationCallOrder[0]!;
    const closeOut = (runHourBlockCloseOutSweep as Mock).mock.invocationCallOrder[0]!;
    expect(renewal).toBeLessThan(billing);
    expect(billing).toBeLessThan(closeOut);
    expect(runHourBlockCloseOutSweep).toHaveBeenCalledWith(asOf);
    // #9243: renewal and billing must agree on "today".
    expect(runContractRenewalSweep).toHaveBeenCalledWith(asOf);
  });

  it('a failing renewal sweep is reported and billing still runs (billing defers, never expires, an un-renewed auto-renew contract) (#9243)', async () => {
    dueRows.push({ id: 'c1', orgId: 'org1' });
    (runContractRenewalSweep as Mock).mockRejectedValueOnce(new Error('renewal boom'));
    generateDueInvoiceMock.mockResolvedValue({
      generated: true, invoiceId: 'inv1', autoIssue: false, actor: ACTOR, priceBookGaps: [], uncoveredDevices: null,
      overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await runBillingSweepJob(new Date('2026-08-02T06:00:00Z'));
      expect(res).toEqual({ billed: 1, failed: 0, deferred: 0 });
      expect(captureExceptionMock).toHaveBeenCalledWith(expect.objectContaining({ message: 'renewal boom' }));
      expect(error).toHaveBeenCalledWith(expect.stringContaining('renewal sweep failed'), 'renewal boom');
    } finally {
      error.mockRestore();
    }
  });
});

describe('already_billed on a due contract is never silent (#9509)', () => {
  beforeEach(() => { dueRows.length = 0; vi.clearAllMocks(); });

  it('logs an error with the contract id and reports it (the pointer sat on a claimed period)', async () => {
    dueRows.push({ id: 'c1', orgId: 'org1' });
    generateDueInvoiceMock.mockResolvedValue({
      generated: false, autoIssue: false, skipped: 'already_billed', priceBookGaps: [], uncoveredDevices: null,
      overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await runContractBillingSweep(new Date('2026-08-02T06:00:00Z'));
      expect(res).toEqual({ billed: 0, failed: 0, deferred: 0 });
      expect(error).toHaveBeenCalledWith(expect.stringContaining('already billed'), 'c1', 'org1');
      expect(captureExceptionMock).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('c1') }));
    } finally {
      error.mockRestore();
    }
  });
});

describe('renewal_pending deferrals are counted and never silent (#9243)', () => {
  beforeEach(() => { dueRows.length = 0; vi.clearAllMocks(); });

  it('counts the deferral, logs an error with the contract id and reports it', async () => {
    dueRows.push({ id: 'c1', orgId: 'org1' });
    generateDueInvoiceMock.mockResolvedValue({
      generated: false, autoIssue: false, skipped: 'renewal_pending', priceBookGaps: [], uncoveredDevices: null,
      overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await runContractBillingSweep(new Date('2027-01-01T06:00:00Z'));
      expect(res).toEqual({ billed: 0, failed: 0, deferred: 1 });
      expect(error).toHaveBeenCalledWith(expect.stringContaining('renewal pending'), 'c1', 'org1');
      expect(captureExceptionMock).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('c1') }));
    } finally {
      error.mockRestore();
    }
  });
});

describe('the two daily runs and the billing day of the partner', () => {
  const dialect = new PgDialect();
  const FIRST = new Date('2027-01-01T05:08:00Z');
  const SECOND = new Date('2027-01-01T12:13:00Z');
  /** Chicago's day has not begun at the first run and has at the second. */
  const chicagoBehind = () => (partnersBehindUtcDay as Mock).mockImplementation(async (at: Date) => (at < new Date('2027-01-01T06:00:00Z') ? ['p-chicago'] : []));
  /** The due select's where; `back` = 1 is the where built just before it (its subquery). */
  const dueWhere = (back = 0) => {
    const calls = (db as unknown as { where: Mock }).where.mock.calls;
    return dialect.sqlToQuery(calls[calls.length - 1 - back]![0] as SQL);
  };

  beforeEach(() => { dueRows.length = 0; vi.clearAllMocks(); (partnersBehindUtcDay as Mock).mockResolvedValue([]); });

  it('the first run leaves out partners still on the day before, unless the contract was due earlier', async () => {
    chicagoBehind();
    await runContractBillingSweep(FIRST);
    const { sql, params } = dueWhere();
    expect(sql).toMatch(/\("contracts"\."next_billing_at" < \$\d+ or "contracts"\."partner_id" not in \(\$\d+\)\)/);
    expect(params).toContain('p-chicago');
  });

  it('the second run takes only what is due today for the partners held back, and had no period today', async () => {
    chicagoBehind();
    await runContractBillingSweep(SECOND, { heldBackOnly: true });
    const { sql, params } = dueWhere();
    expect(sql).toMatch(/"contracts"\."next_billing_at" = \$\d+/);
    expect(sql).toMatch(/"contracts"\."partner_id" in \(\$\d+\)/);
    expect(sql).toContain('not exists');
    expect(params).toContain('p-chicago');
    const billedToday = dueWhere(1);
    expect(billedToday.sql).toContain('"contract_billing_periods"."generated_at"');
    expect(billedToday.params).toContain('2027-01-01T00:00:00Z');
  });

  it('the second run reads no contract when nobody was held back, or the day has still not begun', async () => {
    dueRows.push({ id: 'c1', orgId: 'org1' });
    await runContractBillingSweep(SECOND, { heldBackOnly: true });
    (partnersBehindUtcDay as Mock).mockResolvedValue(['p-chicago']);
    await runContractBillingSweep(SECOND, { heldBackOnly: true });
    expect(generateDueInvoiceMock).not.toHaveBeenCalled();
  });

  it('the second job renews before it bills, with one asOf, and leaves the close-out and the alerts to the first', async () => {
    chicagoBehind();
    dueRows.push({ id: 'c1', orgId: 'org1' });
    generateDueInvoiceMock.mockResolvedValue({
      generated: true, invoiceId: 'inv1', autoIssue: false, actor: ACTOR, priceBookGaps: [], uncoveredDevices: null,
      overages: [], hourBlockCloses: [], hourBlockCloseTruncated: false,
    });
    expect(await runHeldBackBillingJob(SECOND)).toEqual({ billed: 1, failed: 0, deferred: 0 });
    expect(runContractRenewalSweep).toHaveBeenCalledWith(SECOND);
    expect(generateDueInvoiceMock).toHaveBeenCalledWith('c1', SECOND);
    expect((runContractRenewalSweep as Mock).mock.invocationCallOrder[0]!).toBeLessThan(generateDueInvoiceMock.mock.invocationCallOrder[0]!);
    expect(runHourBlockCloseOutSweep).not.toHaveBeenCalled();
    expect(runHourBlockAlertSweep).not.toHaveBeenCalled();
  });

  it('schedules both runs, the second after 12:00 UTC when the day has begun in every zone', async () => {
    queueMock.getRepeatableJobs.mockResolvedValue([{ key: 'old' }]);
    await scheduleContractJobs();
    expect(queueMock.removeRepeatableByKey).toHaveBeenCalledWith('old');
    expect(queueMock.add.mock.calls.map(([name, , opts]) => [name, opts.repeat.pattern])).toEqual([
      ['billing-sweep', '8 5 * * *'], ['billing-held-back', '13 12 * * *'],
    ]);
  });
});
