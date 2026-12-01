/**
 * #12956 W02 Task 12 (R9, plan D10, wave map C10): the pure parts of the Wisp
 * trust report — how one stored attempt is counted, which legacy rows are
 * `unclassified`, the operations order and cap, and the suspensions cursor.
 * The database reads are proved in
 * __tests__/integration/wispTrustReport.integration.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ db: {} }));
vi.mock('./operationSuspension', () => ({
  WISP_ADVERSE_AT_PATTERN: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/,
  pageWispSuspensions: vi.fn(),
  readWispOperationSuspension: vi.fn(),
}));
vi.mock('../aiAgents/graduationService', () => ({ loadWispAssessmentGraduations: vi.fn() }));
vi.mock('../actionIntents/canonicalPolicyKey', async () => {
  const leaf = await import('../aiToolActionKey');
  return {
    canonicalPolicyKey: (actionName: string, args: Record<string, unknown>) => {
      const action = leaf.resolveActionForTool(actionName, args);
      return action ? `${actionName}:${action}` : actionName;
    },
  };
});

import { WISP_TRUST_MAX_OPERATIONS, type WispTrustCounts } from '@breeze/shared';
import {
  addWispTrustRow,
  emptyWispTrustCounts,
  parseWispSuspensionCursor,
  summarizeWispTrust,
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
