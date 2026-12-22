/**
 * #12956 W02 Task 12 (R9, plan D10, wave map C10): the pure parts of the Wisp
 * trust report — how one stored attempt is counted, which legacy rows are
 * `unclassified`, the operations order and cap, and the suspensions cursor.
 * The database reads are proved in
 * __tests__/integration/wispTrustReport.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  /** Rows the system-context reads (a waiting request, then the promotion's user names) resolve to, in order. */
  systemRows: [] as unknown[][],
  /** `wispEvidenceEnabled()`. */
  evidenceOn: true,
  /** Who could approve a Wisp-lane request (`resolveIntentApprovers`). */
  approvers: [] as string[],
  /** `wispActingAvailable(orgId)` (W03b). */
  actingAvailable: false,
}));

vi.mock('../../db', () => ({
  // `SET TRANSACTION READ ONLY` (the report's own transaction) reads no rows.
  db: {
    execute: vi.fn(async (statement: { queryChunks?: unknown[] }) =>
      (JSON.stringify(statement?.queryChunks ?? []).includes('SET TRANSACTION READ ONLY') ? [] : h.systemRows.shift() ?? [])),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  systemDbAccessContext: vi.fn((label?: string) => ({ scope: 'system', label })),
  withDbAccessContext: vi.fn((_context: unknown, fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
  withSystemReadInReadOnlyTransaction: vi.fn((_label: string, fn: () => unknown) => fn()),
}));
vi.mock('../../config/env', () => ({ wispEvidenceEnabled: () => h.evidenceOn, wispActingAvailable: () => h.actingAvailable }));
vi.mock('../actionIntents/intentApprovers', () => ({ resolveIntentApprovers: vi.fn(async () => h.approvers) }));
vi.mock('../actionIntents/partnerAxisApprover', () => ({ intentRequiresPartnerAxisApprover: vi.fn(async () => false) }));
vi.mock('./operationSuspension', () => ({
  WISP_ADVERSE_AT_PATTERN: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/,
  pageWispSuspensions: vi.fn(),
  readWispOperationSuspension: vi.fn(async () => []),
  readWispOperationBlocked: vi.fn(async () => ({ blocked: false, adverse: [], unconfirmed: [] })),
}));
vi.mock('./trustActing', () => ({
  WispReportGrantNotFoundError: class WispReportGrantNotFoundError extends Error {},
  readWispReportGrant: vi.fn(async (_orgId: string, grantId: string) => ({ id: grantId })),
  readWispActingLine: vi.fn(async (_orgId: string, input: { available: boolean; promotionValid: boolean; blocked: boolean }) => ({
    available: input.available,
    policyOptIn: false,
    promotionValid: input.promotionValid,
    blocked: input.blocked,
    grantId: null,
    grantLevel: null,
    limitedBy: null,
  })),
}));
vi.mock('../aiAgents/graduationService', async () => {
  const bar = 6;
  return {
    assessmentPromoteBar: (t: { promoteThreshold: number; sweepPromoteThreshold: number }) =>
      Math.max(t.promoteThreshold, t.sweepPromoteThreshold),
    evaluateWispPromotion: vi.fn(async () => ({ creditedHeld: 2, bar, earliestCreditedAt: '2026-11-01T00:00:00.000Z', blockedReason: 'below_assessment_threshold' })),
    firstWispPromotionBlockedReason: vi.fn(() => 'below_assessment_threshold'),
    loadWispAssessmentGraduations: vi.fn(async () => null),
    readWispLaneAgentId: vi.fn(async () => 'baseline-agent'),
  };
});
vi.mock('./promotions', () => ({
  WISP_BASELINE_AGENT_KIND: 'triage',
  readWispBaselineAgentId: vi.fn(async () => 'baseline-agent'),
  readWispPromotion: vi.fn(),
}));
vi.mock('../actionIntents/canonicalPolicyKey', async () => {
  const leaf = await import('../aiToolActionKey');
  return {
    canonicalPolicyKey: (actionName: string, args: Record<string, unknown>) => {
      const action = leaf.resolveActionForTool(actionName, args);
      return action ? `${actionName}:${action}` : actionName;
    },
  };
});

import { WISP_PILOT_OP_KEY, WISP_TRUST_MAX_OPERATIONS, type WispTrustCounts } from '@breeze/shared';
import { withDbAccessContext, type Database } from '../../db';
import { resolveIntentApprovers } from '../actionIntents/intentApprovers';
import { readWispOperationBlocked, readWispOperationSuspension } from './operationSuspension';
import { readWispActingLine, readWispReportGrant, WispReportGrantNotFoundError } from './trustActing';
import { evaluateWispPromotion, loadWispAssessmentGraduations, readWispLaneAgentId } from '../aiAgents/graduationService';
import { readWispBaselineAgentId, readWispPromotion } from './promotions';
import {
  addWispTrustRow,
  emptyWispTrustCounts,
  loadWispTrustReport,
  parseWispSuspensionCursor,
  summarizeWispTrust,
  WISP_TRUST_UNKNOWN_USER,
  type WispTrustKeyedRow,
  type WispTrustLegacyRow,
  type WispTrustTallyRow,
} from './trustReport';

const ROW: WispTrustTallyRow = {
  status: 'pending_approval',
  errorCode: null,
  decidedVia: null,
  wispDispatch: null,
  wispVerification: null,
  watchState: null,
  watchable: false,
  n: 1,
};

function tally(over: Partial<WispTrustTallyRow>): WispTrustCounts {
  const counts = emptyWispTrustCounts();
  addWispTrustRow(counts, { ...ROW, ...over });
  return counts;
}

/** Only the named counts are non-zero. */
function only(expected: Partial<WispTrustCounts>): WispTrustCounts {
  return { ...emptyWispTrustCounts(), ...expected };
}

describe('addWispTrustRow: one attempt, counted once per dimension', () => {
  it('a Record-only row and a refusal are "not sent"', () => {
    expect(tally({ status: 'cancelled', errorCode: 'wisp_record_only' })).toEqual(only({ proposed: 1, notSent: 1 }));
    expect(tally({ status: 'cancelled', errorCode: 'wisp_refused:outside_ceiling' })).toEqual(only({ proposed: 1, notSent: 1 }));
    // A refusal code this build does not know is still a refusal.
    expect(tally({ status: 'cancelled', errorCode: 'wisp_refused:from_the_future' })).toEqual(only({ proposed: 1, notSent: 1 }));
  });

  it('a pending card awaits approval; a rejection is declined; expiry and withdrawal share a count', () => {
    expect(tally({ status: 'pending_approval' })).toEqual(only({ proposed: 1, awaitingApproval: 1 }));
    expect(tally({ status: 'rejected', decidedVia: 'web' })).toEqual(only({ proposed: 1, declined: 1 }));
    expect(tally({ status: 'expired' })).toEqual(only({ proposed: 1, expiredOrWithdrawn: 1 }));
    expect(tally({ status: 'cancelled', errorCode: null })).toEqual(only({ proposed: 1, expiredOrWithdrawn: 1 }));
    expect(tally({ status: 'a_status_from_the_future' })).toEqual(only({ proposed: 1, expiredOrWithdrawn: 1 }));
  });

  it('acceptance is by policy only for an automated decided_via; any other acceptance is a person\'s', () => {
    for (const via of ['policy', 'ticket_autonomy', 'script_reviewer']) {
      expect(tally({ status: 'approved', decidedVia: via })).toEqual(only({ proposed: 1, acceptedByPolicy: 1 }));
    }
    expect(tally({ status: 'approved', decidedVia: 'web' })).toEqual(only({ proposed: 1, acceptedByPerson: 1 }));
    expect(tally({ status: 'executing', decidedVia: 'mobile' })).toEqual(only({ proposed: 1, acceptedByPerson: 1 }));
    // An accepted row with no recorded channel is never credited to policy.
    expect(tally({ status: 'approved', decidedVia: null })).toEqual(only({ proposed: 1, acceptedByPerson: 1 }));
  });

  it('a released attempt keeps its acceptance and adds its outcome', () => {
    expect(tally({ status: 'completed', decidedVia: 'web', watchable: false }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, done: 1, notChecked: 1 }));
    expect(tally({ status: 'failed', decidedVia: 'policy', errorCode: 'tool_returned_error', wispDispatch: 'dispatched' }))
      .toEqual(only({ proposed: 1, acceptedByPolicy: 1, failed: 1 }));
  });

  it('a restart refused at release is "not run", by its reason, never "failed"', () => {
    expect(tally({ status: 'failed', decidedVia: 'web', errorCode: 'wisp_service_running', wispDispatch: 'not_dispatched' }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, notRunRunning: 1 }));
    expect(tally({ status: 'failed', decidedVia: 'web', errorCode: 'wisp_service_unconfirmed', wispDispatch: 'not_dispatched' }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, notRunUnconfirmed: 1 }));
  });

  it('W03b: an authorised attempt withdrawn before sending, or not delivered, is "not run" in its own bucket', () => {
    expect(tally({ status: 'cancelled', decidedVia: 'policy', errorCode: 'wisp_withdrawn:device:offline' }))
      .toEqual(only({ proposed: 1, acceptedByPolicy: 1, notRunWithdrawn: 1 }));
    // A withdrawal reason this build does not know is still a withdrawal.
    expect(tally({ status: 'cancelled', decidedVia: 'policy', errorCode: 'wisp_withdrawn:from_the_future' }))
      .toEqual(only({ proposed: 1, acceptedByPolicy: 1, notRunWithdrawn: 1 }));
    expect(tally({ status: 'failed', decidedVia: 'policy', errorCode: 'wisp_not_delivered', wispDispatch: 'not_dispatched' }))
      .toEqual(only({ proposed: 1, acceptedByPolicy: 1, notRunNotDelivered: 1 }));
    // Neither is ever read as "monitoring could not confirm the service was down".
    expect(tally({ status: 'cancelled', decidedVia: 'policy', errorCode: 'wisp_withdrawn:lease_expired' }).notRunUnconfirmed).toBe(0);
  });

  it('a failure is counted by its dispatch disposition: only a sent failure is "failed"; one that may have run is indeterminate', () => {
    expect(tally({ status: 'failed', decidedVia: 'web', errorCode: 'tool_returned_error', wispDispatch: 'indeterminate' }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, indeterminate: 1 }));
    expect(tally({ status: 'failed', decidedVia: 'web', errorCode: 'tool_returned_error', wispDispatch: 'dispatched' }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, failed: 1 }));
  });

  it('an approved attempt never sent for another reason is "not run for another reason", never "failed"', () => {
    // A command refused before send or with no command row (the report's no_row / refused_before_send).
    expect(tally({ status: 'failed', decidedVia: 'web', errorCode: 'tool_returned_error', wispDispatch: 'not_dispatched' }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, notRunOther: 1 }));
    // A stop before the tool ran.
    expect(tally({ status: 'failed', decidedVia: 'policy', errorCode: 'session_required', wispDispatch: 'not_dispatched' }))
      .toEqual(only({ proposed: 1, acceptedByPolicy: 1, notRunOther: 1 }));
    // A legacy failure (no disposition) that was never claimed: nothing ran.
    expect(tally({ status: 'failed', decidedVia: 'web', errorCode: 'content_changed', wispDispatch: null, claimed: false, executed: false }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, notRunOther: 1 }));
    // A sent failure is still "failed".
    expect(tally({ status: 'failed', decidedVia: 'web', errorCode: 'tool_returned_error', wispDispatch: 'dispatched' }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, failed: 1 }));
  });

  it('a failure with no disposition reads by C7\'s legacy rule', () => {
    const legacy = { status: 'failed', decidedVia: 'web', wispDispatch: null } as const;
    // Reaped: may have run.
    expect(tally({ ...legacy, errorCode: 'execution_lost', claimed: true, executed: false }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, indeterminate: 1 }));
    expect(tally({ ...legacy, errorCode: 'execution_lost', claimed: true, executed: true }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, indeterminate: 1 }));
    // Claimed, no completion recorded: may have run.
    expect(tally({ ...legacy, errorCode: 'tool_returned_error', claimed: true, executed: false }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, indeterminate: 1 }));
    // Completed by the device and failed: the suspension's adverse rule, a sent failure.
    expect(tally({ ...legacy, errorCode: 'tool_returned_error', claimed: true, executed: true }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, failed: 1 }));
  });

  it('a done attempt with an indeterminate disposition is counted beside done', () => {
    expect(tally({ status: 'completed', decidedVia: 'web', wispDispatch: 'indeterminate', watchable: false }))
      .toEqual(only({ proposed: 1, acceptedByPerson: 1, done: 1, indeterminate: 1, notChecked: 1 }));
  });

  it('a done attempt\'s verification: the written verdict wins, then the watch, then whether Wisp watches the operation', () => {
    const done = { status: 'completed', decidedVia: 'web' } as const;
    expect(tally({ ...done, wispVerification: 'held', watchState: 'held_qualified', watchable: true })).toMatchObject({ held: 1 });
    expect(tally({ ...done, wispVerification: 'did_not_hold', watchState: 'recurred', watchable: true })).toMatchObject({ didNotHold: 1 });
    expect(tally({ ...done, wispVerification: 'unknown', watchState: 'inconclusive', watchable: true })).toMatchObject({ unknown: 1 });
    expect(tally({ ...done, watchState: 'watching', watchable: true })).toMatchObject({ checking: 1 });
    expect(tally({ ...done, watchState: 'pending', watchable: true })).toMatchObject({ checking: 1 });
    // A watchable attempt with no watch proves nothing.
    expect(tally({ ...done, watchable: true })).toMatchObject({ unknown: 1, held: 0 });
    expect(tally({ ...done, watchable: false })).toMatchObject({ notChecked: 1 });
    // Verification is read only on a done attempt.
    expect(tally({ status: 'failed', errorCode: 'x', wispVerification: 'did_not_hold' })).toMatchObject({ didNotHold: 0, held: 0, unknown: 0 });
  });

  it('a grouped row counts n times', () => {
    expect(tally({ status: 'pending_approval', n: 7 })).toEqual(only({ proposed: 7, awaitingApproval: 7 }));
  });
});

describe('summarizeWispTrust', () => {
  const legacy = (over: Partial<WispTrustLegacyRow>): WispTrustLegacyRow => ({
    ...ROW,
    actionName: 'manage_services',
    args: { action: 'restart', serviceName: 'Spooler' },
    ...over,
  });

  it('keys legacy rows from their stored arguments; a multiplexer\'s sub-operations are separate operations', () => {
    const report = summarizeWispTrust({
      keyed: [{ ...ROW, opKey: 'manage_services:restart', n: 2 }],
      legacy: [
        legacy({}),
        legacy({ actionName: 'execute_command', args: { commandType: 'flush_dns' } }),
        legacy({ actionName: 'execute_command', args: { commandType: 'clear_temp' } }),
      ],
      legacyTotal: 3,
    });
    expect(report.operations.map((o) => [o.opKey, o.counts.proposed])).toEqual([
      ['manage_services:restart', 3],
      ['execute_command:clear_temp', 1],
      ['execute_command:flush_dns', 1],
    ]);
    expect(report.totals.proposed).toBe(5);
    expect(report.unclassified).toBe(0);
    expect(report.legacyRowsOmitted).toBe(0);
  });

  it('a legacy refusal of a multiplexer not keyed on `action` is unclassified (its sub-operation was redacted)', () => {
    const refused = { status: 'cancelled', errorCode: 'wisp_refused:outside_ceiling' };
    const report = summarizeWispTrust({
      keyed: [],
      legacy: [
        legacy({ ...refused, actionName: 'execute_command', args: { action: 'run' } }),
        legacy({ ...refused, actionName: 'execute_command', args: {} }),
        // Keyed on `action`, which a refused row keeps: classified.
        legacy({ ...refused, actionName: 'manage_services', args: { action: 'restart' } }),
        // Not a refusal: its arguments are whole, so it is classified.
        legacy({ status: 'cancelled', errorCode: 'wisp_record_only', actionName: 'execute_command', args: { commandType: 'flush_dns' } }),
      ],
      legacyTotal: 4,
    });
    expect(report.unclassified).toBe(2);
    expect(report.operations.map((o) => o.opKey).sort()).toEqual(['execute_command:flush_dns', 'manage_services:restart']);
    // Unclassified rows are still the org's proposals, not sent.
    expect(report.totals).toMatchObject({ proposed: 4, notSent: 4 });
  });

  it('one operation\'s outcome counts add up to its proposed, and its accepted attempts to their outcomes', () => {
    const at = { opKey: 'manage_services:restart', decidedVia: 'web', wispVerification: null, watchState: null } as const;
    const rows: WispTrustKeyedRow[] = [
      { ...at, status: 'pending_approval', errorCode: null, decidedVia: null, wispDispatch: null, n: 1 },
      { ...at, status: 'cancelled', errorCode: 'wisp_record_only', decidedVia: null, wispDispatch: null, n: 2 },
      { ...at, status: 'rejected', errorCode: null, wispDispatch: null, n: 1 },
      { ...at, status: 'expired', errorCode: null, decidedVia: null, wispDispatch: null, n: 1 },
      { ...at, status: 'approved', errorCode: null, wispDispatch: null, n: 1 },
      { ...at, status: 'failed', errorCode: 'wisp_service_running', wispDispatch: 'not_dispatched', n: 1 },
      { ...at, status: 'failed', errorCode: 'wisp_service_unconfirmed', wispDispatch: 'not_dispatched', n: 1 },
      { ...at, status: 'failed', errorCode: 'tool_returned_error', wispDispatch: 'not_dispatched', n: 3 },
      { ...at, status: 'failed', errorCode: 'session_required', wispDispatch: 'not_dispatched', n: 1 },
      { ...at, status: 'failed', errorCode: 'tool_returned_error', wispDispatch: 'dispatched', n: 2 },
      { ...at, status: 'failed', errorCode: 'tool_returned_error', wispDispatch: 'indeterminate', n: 1 },
      { ...at, status: 'completed', errorCode: null, wispDispatch: 'dispatched', n: 4 },
    ];
    const [op] = summarizeWispTrust({ keyed: rows, legacy: [], legacyTotal: 0 }).operations;
    const c = op!.counts;
    expect(c.proposed).toBe(19);
    expect(c.notSent + c.awaitingApproval + c.acceptedByPerson + c.acceptedByPolicy + c.declined + c.expiredOrWithdrawn).toBe(c.proposed);
    expect(c).toMatchObject({ notRunRunning: 1, notRunUnconfirmed: 1, notRunOther: 4, failed: 2, indeterminate: 1, done: 4 });
    // Every accepted attempt but the one still approved has exactly one outcome
    // (no done attempt here is indeterminate, so indeterminate counts failures only).
    const live = 1;
    expect(c.notRunRunning + c.notRunUnconfirmed + c.notRunOther + c.failed + c.indeterminate + c.done + live)
      .toBe(c.acceptedByPerson + c.acceptedByPolicy);
  });

  it('reports the legacy rows beyond the scan as omitted', () => {
    const report = summarizeWispTrust({ keyed: [], legacy: [legacy({})], legacyTotal: 12_345 });
    expect(report.legacyRowsOmitted).toBe(12_344);
  });

  it('orders operations by proposed, then key, and keeps at most WISP_TRUST_MAX_OPERATIONS', () => {
    const keyed = Array.from({ length: WISP_TRUST_MAX_OPERATIONS + 5 }, (_, i) => ({
      ...ROW,
      opKey: `tool_${String(i).padStart(3, '0')}`,
      n: i === 7 ? 100 : 1,
    }));
    const report = summarizeWispTrust({ keyed, legacy: [], legacyTotal: 0 });
    expect(report.operations).toHaveLength(WISP_TRUST_MAX_OPERATIONS);
    expect(report.operations[0]!.opKey).toBe('tool_007');
    expect(report.operations[1]!.opKey).toBe('tool_000');
    // Totals cover every operation, not only the listed ones.
    expect(report.totals.proposed).toBe(100 + WISP_TRUST_MAX_OPERATIONS + 4);
  });

  it('an always-listed operation is listed with zero counts when the window has none of its rows (W03a)', () => {
    const report = summarizeWispTrust({
      keyed: [{ ...ROW, opKey: 'execute_command:flush_dns', n: 2 }],
      legacy: [],
      legacyTotal: 0,
      alwaysListed: [WISP_PILOT_OP_KEY],
    });
    expect(report.operations.map((o) => [o.opKey, o.counts.proposed])).toEqual([
      ['execute_command:flush_dns', 2],
      [WISP_PILOT_OP_KEY, 0],
    ]);
    expect(report.operations[1]!.counts).toEqual(emptyWispTrustCounts());
    // The totals are the window's rows only.
    expect(report.totals.proposed).toBe(2);
    expect(summarizeWispTrust({ keyed: [], legacy: [], legacyTotal: 0, alwaysListed: [WISP_PILOT_OP_KEY] }).operations)
      .toEqual([{ opKey: WISP_PILOT_OP_KEY, counts: emptyWispTrustCounts() }]);
  });

  it('an always-listed operation keeps its place past the cap, and the list stays at the cap', () => {
    const keyed = Array.from({ length: WISP_TRUST_MAX_OPERATIONS + 5 }, (_, i) => ({
      ...ROW,
      opKey: `tool_${String(i).padStart(3, '0')}`,
      n: 5,
    }));
    const report = summarizeWispTrust({ keyed, legacy: [], legacyTotal: 0, alwaysListed: [WISP_PILOT_OP_KEY] });
    expect(report.operations).toHaveLength(WISP_TRUST_MAX_OPERATIONS);
    // Sorted as every other row: by proposed, so the quiet pilot row is last.
    expect(report.operations.at(-1)).toEqual({ opKey: WISP_PILOT_OP_KEY, counts: emptyWispTrustCounts() });
    expect(report.operations.map((o) => o.opKey)).not.toContain(`tool_${String(WISP_TRUST_MAX_OPERATIONS - 1).padStart(3, '0')}`);
  });

  it('marks an operation Wisp watches, so a done attempt with no watch reads unknown, never not checked', () => {
    const report = summarizeWispTrust({
      keyed: [
        { ...ROW, opKey: 'manage_services:restart', status: 'completed', decidedVia: 'web' },
        { ...ROW, opKey: 'manage_services:stop', status: 'completed', decidedVia: 'web' },
      ],
      legacy: [],
      legacyTotal: 0,
    });
    const byKey = new Map(report.operations.map((o) => [o.opKey, o.counts]));
    expect(byKey.get('manage_services:restart')).toMatchObject({ unknown: 1, notChecked: 0 });
    expect(byKey.get('manage_services:stop')).toMatchObject({ unknown: 0, notChecked: 1 });
  });
});

describe('parseWispSuspensionCursor', () => {
  const at = '2026-12-01T10:11:12.123456Z';
  const id = '6f1c2a34-5b6d-4e7f-8a9b-0c1d2e3f4a5b';

  it('reads `<adverseAt>|<intentId>`, split on the last `|`', () => {
    expect(parseWispSuspensionCursor(`${at}|${id}`)).toEqual({ adverseAt: at, intentId: id });
    expect(parseWispSuspensionCursor(`${at}|${id.toUpperCase()}`)).toEqual({ adverseAt: at, intentId: id });
  });

  it('refuses anything else', () => {
    for (const raw of [
      '',
      at,
      id,
      `${at}|`,
      `|${id}`,
      `${at}|${id}|`,
      `${at}|x|${id}`,
      `2026-12-01T10:11:12.123Z|${id}`,
      `${at}|not-a-uuid`,
      `${at} |${id}`,
      // The shape, but no such instant.
      `2026-99-99T00:00:00.000000Z|${id}`,
      `2026-02-30T10:11:12.123456Z|${id}`,
      `2026-12-01T24:00:00.000000Z|${id}`,
      `2026-12-01T10:60:12.123456Z|${id}`,
    ]) {
      expect(parseWispSuspensionCursor(raw), raw).toBeNull();
    }
  });
});

// W03a (wave map C10 "Trust row", C12): the pilot row's promotion. The SQL is
// proved on a live database in wispTrustReport.integration.test.ts; here, how
// a reading becomes the wire, and that a fault fails the report.
describe('loadWispTrustReport — the pilot promotion (W03a)', () => {
  const ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const REQUESTER = '44444444-4444-4444-8444-444444444444';
  const APPROVER = '55555555-5555-4555-8555-555555555555';
  const PROMOTION = '66666666-6666-4666-8666-666666666666';
  const PROMOTED_AT = new Date('2026-11-20T09:30:00.123Z');

  /** The request-context executor: the clock, then no keyed and no legacy rows. */
  function quietExecutor(): Database {
    const queue: unknown[][] = [[{ generated_at: '2026-12-01T00:00:00.000Z' }], [], []];
    return { execute: vi.fn(async () => queue.shift() ?? []) } as unknown as Database;
  }

  const promotionRow = { id: PROMOTION, requestedByUserId: REQUESTER, approvedByUserId: APPROVER, promotedAt: PROMOTED_AT, revokedAt: null };
  const READER = '77777777-7777-4777-8777-777777777777';
  /** The reader's own access context, the one the report's transaction opens with. */
  const READER_ACCESS = {
    scope: 'organization' as const, orgId: ORG, accessibleOrgIds: [ORG], accessiblePartnerIds: [], userId: READER, currentPartnerId: null,
  };

  beforeEach(() => {
    h.systemRows.length = 0;
    h.evidenceOn = true;
    h.approvers = [];
    vi.mocked(resolveIntentApprovers).mockClear();
    vi.mocked(withDbAccessContext).mockClear();
    vi.mocked(readWispOperationSuspension).mockReset().mockResolvedValue([]);
    vi.mocked(readWispOperationBlocked).mockReset().mockResolvedValue({ blocked: false, adverse: [], unconfirmed: [] });
    vi.mocked(readWispActingLine).mockClear();
    vi.mocked(readWispReportGrant).mockClear();
    h.actingAvailable = false;
    vi.mocked(readWispPromotion).mockReset();
    vi.mocked(readWispLaneAgentId).mockReset().mockResolvedValue('baseline-agent');
    vi.mocked(readWispBaselineAgentId).mockReset().mockResolvedValue('baseline-agent');
    vi.mocked(evaluateWispPromotion).mockReset().mockResolvedValue({ creditedHeld: 2, bar: 6, earliestCreditedAt: '2026-11-01T00:00:00.000Z', blockedReason: 'below_assessment_threshold' } as never);
    vi.mocked(loadWispAssessmentGraduations).mockReset().mockResolvedValue(null);
  });

  it('a quiet org lists the pilot row with its promotion, the names of both people, and acting off', async () => {
    vi.mocked(readWispPromotion).mockResolvedValue({ row: promotionRow as never, valid: true, invalidBy: null });
    // No waiting request; then the two names.
    h.systemRows.push([], [{ id: REQUESTER, name: 'Requesting operator' }, { id: APPROVER, name: 'Approving operator' }]);
    const report = await loadWispTrustReport(ORG, 30, quietExecutor(), { access: READER_ACCESS });
    expect(report.operations).toEqual([{
      opKey: WISP_PILOT_OP_KEY,
      counts: emptyWispTrustCounts(),
      graduation: null,
      adverseCount: 0,
      promotion: {
        creditedHeld: 2,
        bar: 6,
        earliestCreditedAt: '2026-11-01T00:00:00.000Z',
        blockedReason: 'below_assessment_threshold',
        current: {
          id: PROMOTION,
          promotedAt: '2026-11-20T09:30:00.123Z',
          requestedBy: 'Requesting operator',
          approvedBy: 'Approving operator',
          valid: true,
          invalidBy: null,
        },
        pendingRequest: null,
        requestRefusal: 'promotion_not_removed',
        actingAvailable: false,
        acting: {
          available: false,
          policyOptIn: false,
          promotionValid: true,
          blocked: false,
          grantId: null,
          grantLevel: null,
          limitedBy: null,
        },
      },
    }]);
    // Eligibility is evaluated over the baseline agent, told the promotion's validity.
    expect(evaluateWispPromotion).toHaveBeenCalledWith(ORG, 'baseline-agent', WISP_PILOT_OP_KEY, { promotionValid: true });
    // Graduation's `promoted` is this reading, for the pilot key only.
    expect(vi.mocked(loadWispAssessmentGraduations).mock.calls[0]![2]).toEqual({ validPromotionKeys: new Set([WISP_PILOT_OP_KEY]) });
  });

  it('a user who no longer exists, or has no name, reads as a neutral word, never an id', async () => {
    vi.mocked(readWispPromotion).mockResolvedValue({ row: promotionRow as never, valid: false, invalidBy: 'adverse_after' });
    h.systemRows.push([], [{ id: APPROVER, name: null }]);
    const report = await loadWispTrustReport(ORG, 30, quietExecutor(), { access: READER_ACCESS });
    const current = report.operations[0]!.promotion!.current!;
    expect(current).toMatchObject({ requestedBy: WISP_TRUST_UNKNOWN_USER, approvedBy: WISP_TRUST_UNKNOWN_USER, valid: false, invalidBy: 'adverse_after' });
    expect(JSON.stringify(current)).not.toContain(REQUESTER);
    expect(JSON.stringify(current)).not.toContain(APPROVER);
    // An invalid promotion is never `promoted`.
    expect(vi.mocked(loadWispAssessmentGraduations).mock.calls[0]![2]).toEqual({ validPromotionKeys: new Set() });
  });

  it('no promotion ever: current is null and acting is off', async () => {
    vi.mocked(readWispPromotion).mockResolvedValue({ row: null, valid: false, invalidBy: null });
    const report = await loadWispTrustReport(ORG, 30, quietExecutor(), { access: READER_ACCESS });
    expect(report.operations[0]!.promotion).toMatchObject({ current: null, actingAvailable: false });
  });

  it('no baseline triage agent: zero credited restarts against the default bar, nothing evaluated', async () => {
    vi.mocked(readWispPromotion).mockResolvedValue({ row: null, valid: false, invalidBy: null });
    vi.mocked(readWispLaneAgentId).mockResolvedValue(null);
    const report = await loadWispTrustReport(ORG, 30, quietExecutor(), { access: READER_ACCESS });
    expect(report.operations[0]!.promotion).toMatchObject({ creditedHeld: 0, earliestCreditedAt: null, current: null });
    expect(evaluateWispPromotion).not.toHaveBeenCalled();
  });

  it('a fault reading the promotion fails the report: it never shows a promotion as valid, or as absent', async () => {
    vi.mocked(readWispPromotion).mockRejectedValue(new Error('read fault'));
    await expect(loadWispTrustReport(ORG, 30, quietExecutor(), { access: READER_ACCESS })).rejects.toThrow('read fault');
    vi.mocked(readWispPromotion).mockResolvedValue({ row: promotionRow as never, valid: true, invalidBy: null });
    vi.mocked(evaluateWispPromotion).mockRejectedValueOnce(new Error('credit fault'));
    await expect(loadWispTrustReport(ORG, 30, quietExecutor(), { access: READER_ACCESS })).rejects.toThrow('credit fault');
  });

  it('the promotion, its progress, the suspension and a waiting request are read in one repeatable-read snapshot', async () => {
    vi.mocked(readWispPromotion).mockResolvedValue({ row: promotionRow as never, valid: false, invalidBy: 'adverse_after' });
    vi.mocked(readWispOperationBlocked).mockResolvedValue({ blocked: true, adverse: [{ intentId: 'x' }, { intentId: 'y' }] as never, unconfirmed: [] });
    h.systemRows.push([], []);
    let inSnapshot = false;
    vi.mocked(withDbAccessContext).mockImplementationOnce(async (_context, fn) => {
      inSnapshot = true;
      try { return await fn(); } finally { inSnapshot = false; }
    });
    const seenInSnapshot: boolean[] = [];
    vi.mocked(readWispActingLine).mockImplementationOnce(async (_orgId, input) => {
      seenInSnapshot.push(inSnapshot);
      return { available: input.available, policyOptIn: true, promotionValid: input.promotionValid, blocked: input.blocked, grantId: null, grantLevel: null, limitedBy: null };
    });
    // W03b fix round: the graduation lane is read in the SAME snapshot as the promotion.
    const graduationInSnapshot: boolean[] = [];
    vi.mocked(loadWispAssessmentGraduations).mockImplementationOnce(async () => {
      graduationInSnapshot.push(inSnapshot);
      return null;
    });
    const report = await loadWispTrustReport(ORG, 30, quietExecutor(), { access: READER_ACCESS, reader: { userId: READER } });
    expect(vi.mocked(withDbAccessContext)).toHaveBeenCalledTimes(1);
    // The snapshot is opened in the reader's own access context.
    expect(vi.mocked(withDbAccessContext).mock.calls[0]![0]).toBe(READER_ACCESS);
    expect(vi.mocked(withDbAccessContext).mock.calls[0]![2]).toEqual({ isolationLevel: 'repeatable read' });
    expect(graduationInSnapshot).toEqual([true]);
    // The pilot's suspension count is the one read beside its validity (once, inside that snapshot).
    expect(report.operations[0]!.adverseCount).toBe(2);
    expect(readWispOperationBlocked).toHaveBeenCalledTimes(1);
    // On the report's own executor (the reader's context), not a raised read.
    expect(vi.mocked(readWispOperationBlocked).mock.calls[0]!.length).toBe(3);
    // W03b: the acting line is read in the same snapshot, told the same validity and block.
    expect(seenInSnapshot).toEqual([true]);
    expect(report.operations[0]!.promotion!.acting).toMatchObject({ promotionValid: false, blocked: true, policyOptIn: true });
  });

  it('W03b: adverseCount counts exactly what blocks unattended work (adverse and unconfirmed), so > 0 still means suspended', async () => {
    vi.mocked(readWispPromotion).mockResolvedValue({ row: null, valid: false, invalidBy: null });
    vi.mocked(readWispOperationBlocked).mockResolvedValue({
      blocked: true,
      adverse: [{ intentId: 'a' }] as never,
      unconfirmed: [{ intentId: 'u1', deviceId: null }, { intentId: 'u2', deviceId: null }],
    });
    const report = await loadWispTrustReport(ORG, 30, quietExecutor(), { access: READER_ACCESS });
    expect(report.operations[0]!.adverseCount).toBe(3);
    // Only unconfirmed attempts: still suspended for unattended work.
    vi.mocked(readWispOperationBlocked).mockResolvedValue({ blocked: true, adverse: [], unconfirmed: [{ intentId: 'u1', deviceId: null }] });
    expect((await loadWispTrustReport(ORG, 30, quietExecutor(), { access: READER_ACCESS })).operations[0]!.adverseCount).toBe(1);
  });

  it('W03b fix round: the selected grant is checked inside the snapshot, first; a grant that does not reach the org throws before any count is read', async () => {
    const GRANT = '12121212-1212-4212-8212-121212121212';
    let inSnapshot = false;
    vi.mocked(withDbAccessContext).mockImplementationOnce(async (_context, fn) => {
      inSnapshot = true;
      try { return await fn(); } finally { inSnapshot = false; }
    });
    const checkedInSnapshot: boolean[] = [];
    vi.mocked(readWispReportGrant).mockImplementationOnce(async () => {
      checkedInSnapshot.push(inSnapshot);
      return null;
    });
    const executor = quietExecutor();
    await expect(loadWispTrustReport(ORG, 30, executor, { access: READER_ACCESS, grantId: GRANT })).rejects.toBeInstanceOf(WispReportGrantNotFoundError);
    expect(checkedInSnapshot).toEqual([true]);
    expect(vi.mocked(readWispReportGrant)).toHaveBeenCalledWith(ORG, GRANT);
    expect(vi.mocked(executor.execute)).not.toHaveBeenCalled();
    expect(readWispPromotion).not.toHaveBeenCalled();
  });

  it('who else could approve is read after the snapshot closes (it opens reads of its own)', async () => {
    vi.mocked(readWispPromotion).mockResolvedValue({ row: null, valid: false, invalidBy: null });
    vi.mocked(evaluateWispPromotion).mockResolvedValue({ creditedHeld: 6, bar: 6, earliestCreditedAt: '2026-11-01T00:00:00.000Z', blockedReason: null } as never);
    let inSnapshot = false;
    vi.mocked(withDbAccessContext).mockImplementationOnce(async (_context, fn) => {
      inSnapshot = true;
      try { return await fn(); } finally { inSnapshot = false; }
    });
    const approversInSnapshot: boolean[] = [];
    vi.mocked(resolveIntentApprovers).mockImplementationOnce(async () => {
      approversInSnapshot.push(inSnapshot);
      return ['someone-else'];
    });
    const report = await loadWispTrustReport(ORG, 30, quietExecutor(), { access: READER_ACCESS, reader: { userId: READER } });
    expect(approversInSnapshot).toEqual([false]);
    expect(report.operations[0]!.promotion!.requestRefusal).toBeNull();
  });

  it('W03b: actingAvailable is the one availability predicate for the org, passed to the acting line with the selected grant', async () => {
    vi.mocked(readWispPromotion).mockResolvedValue({ row: null, valid: false, invalidBy: null });
    const GRANT = '12121212-1212-4212-8212-121212121212';
    for (const available of [false, true]) {
      h.actingAvailable = available;
      vi.mocked(readWispActingLine).mockClear();
      const report = await loadWispTrustReport(ORG, 30, quietExecutor(), { access: READER_ACCESS, grantId: GRANT });
      expect(report.operations[0]!.promotion!.actingAvailable).toBe(available);
      expect(vi.mocked(readWispActingLine).mock.calls[0]).toEqual([ORG, { available, promotionValid: false, blocked: false, grantId: GRANT }]);
    }
  });

  describe('whether the reader can request a promotion now (first reason that applies)', () => {
    const noPromotion = () => vi.mocked(readWispPromotion).mockResolvedValue({ row: null, valid: false, invalidBy: null });
    const eligible = () => vi.mocked(evaluateWispPromotion).mockResolvedValue({
      creditedHeld: 6, bar: 6, earliestCreditedAt: '2026-11-01T00:00:00.000Z', blockedReason: null,
    } as never);
    const promotionOf = async () => (await loadWispTrustReport(ORG, 30, quietExecutor(), { access: READER_ACCESS, reader: { userId: READER } })).operations[0]!.promotion!;

    it('proof collection off: evidence_off, whatever else holds, and nobody is looked up', async () => {
      h.evidenceOn = false;
      vi.mocked(readWispPromotion).mockResolvedValue({ row: promotionRow as never, valid: true, invalidBy: null });
      h.systemRows.push([{ requested_at: '2026-11-21T08:00:00.000Z', name: 'First operator' }], []);
      expect(await promotionOf()).toMatchObject({ requestRefusal: 'evidence_off' });
      expect(resolveIntentApprovers).not.toHaveBeenCalled();
    });

    it('a promotion never removed, valid or ended: promotion_not_removed', async () => {
      eligible();
      for (const reading of [
        { row: promotionRow, valid: true, invalidBy: null },
        { row: promotionRow, valid: false, invalidBy: 'baseline_replaced' },
      ]) {
        vi.mocked(readWispPromotion).mockResolvedValue(reading as never);
        h.systemRows.push([], []);
        expect(await promotionOf()).toMatchObject({ requestRefusal: 'promotion_not_removed' });
      }
      // A removed one does not hold back a new request.
      h.approvers = ['someone-else'];
      vi.mocked(readWispPromotion).mockResolvedValue({ row: { ...promotionRow, revokedAt: new Date() } as never, valid: false, invalidBy: 'revoked' });
      h.systemRows.push([], []);
      expect(await promotionOf()).toMatchObject({ requestRefusal: null });
    });

    it('a request waiting: who asked (a name, never an id) and when, and request_pending', async () => {
      eligible();
      noPromotion();
      h.systemRows.push([{ requested_at: '2026-11-21T08:00:00.000Z', name: 'First operator' }]);
      const promotion = await promotionOf();
      expect(promotion).toMatchObject({
        pendingRequest: { requestedBy: 'First operator', requestedAt: '2026-11-21T08:00:00.000Z' },
        requestRefusal: 'request_pending',
      });
      h.systemRows.push([{ requested_at: '2026-11-21T08:00:00.000Z', name: null }]);
      expect((await promotionOf()).pendingRequest).toEqual({ requestedBy: WISP_TRUST_UNKNOWN_USER, requestedAt: '2026-11-21T08:00:00.000Z' });
    });

    it('the evidence holds it back: blocked (the blocked reason says why)', async () => {
      noPromotion();
      h.systemRows.push([]);
      expect(await promotionOf()).toMatchObject({ blockedReason: 'below_assessment_threshold', requestRefusal: 'blocked' });
      expect(resolveIntentApprovers).not.toHaveBeenCalled();
    });

    it('the executor\'s agent switched off, or not the one the evidence is keyed by: baseline_off, and nobody is looked up', async () => {
      eligible();
      for (const executorAgent of [null, 'another-agent']) {
        noPromotion();
        vi.mocked(readWispBaselineAgentId).mockResolvedValue(executorAgent);
        h.systemRows.push([]);
        expect(await promotionOf()).toMatchObject({ blockedReason: null, requestRefusal: 'baseline_off' });
      }
      expect(resolveIntentApprovers).not.toHaveBeenCalled();
    });

    it('nobody but the reader could approve: no_second_person; someone else: null', async () => {
      eligible();
      noPromotion();
      h.approvers = [READER];
      h.systemRows.push([]);
      expect(await promotionOf()).toMatchObject({ requestRefusal: 'no_second_person' });
      // The same pool the promote route fans out to: org-wide governance applies to this request.
      expect(vi.mocked(resolveIntentApprovers).mock.calls[0]).toEqual([ORG, { requireOrgWideGovernance: true }]);
      h.approvers = [READER, 'someone-else'];
      h.systemRows.push([]);
      expect(await promotionOf()).toMatchObject({ requestRefusal: null, pendingRequest: null });
    });
  });
});
