/**
 * #12956 W03b Task 9 (plan D11): the words a person reads about an unattended
 * Wisp restart. Pure; every sentence and title is scanned for codes and ids.
 */
import { describe, expect, it } from 'vitest';
import {
  WISP_EXPIRED_SENTENCE,
  WISP_IN_PROGRESS_SENTENCE,
  WISP_LATE_FAILURE_SENTENCE,
  WISP_NO_APPROVER_SENTENCE,
  WISP_UNCONFIRMED_SENTENCE,
  isNoEligibleApproverCode,
  isPolicyAuthorizedWispAttempt,
  wispAttemptOutcome,
  wispAttemptSentence,
  wispAttemptTitle,
  wispRestartLabel,
  wispRestartNames,
  type WispAttemptCopyRow,
} from './actionReportCopy';

const CMD = 'c0ffee00-0000-4000-8000-000000000001';
const names = { service: 'Spooler', device: 'FRONT-DESK' };
const reasonInWords = (reason: string) => (reason === 'kill:engaged' ? 'the emergency stop for AI agents was used' : 'a check did not pass');

const row = (over: Partial<WispAttemptCopyRow>): WispAttemptCopyRow => ({
  status: 'approved', errorCode: null, decidedVia: 'policy', triggerKind: 'wisp_assessment',
  wispUnattendedReason: 'authorized', wispDispatch: null, wispCommandId: null, ...over,
});

/** Every D11 row the copy distinguishes, with its expected sentence. */
const CASES: Array<[string, WispAttemptCopyRow, string]> = [
  ['approved', row({ status: 'approved' }), WISP_IN_PROGRESS_SENTENCE],
  ['executing', row({ status: 'executing', wispDispatch: 'pending', wispCommandId: CMD }), WISP_IN_PROGRESS_SENTENCE],
  ['withdrawn', row({ status: 'cancelled', errorCode: 'wisp_withdrawn:kill:engaged' }), 'Wisp did not restart Spooler on FRONT-DESK: the emergency stop for AI agents was used.'],
  ['not sent', row({ status: 'failed', errorCode: 'wisp_not_delivered', wispDispatch: 'not_sent' }), 'Wisp did not restart Spooler on FRONT-DESK: the device could not be reached.'],
  ['could not confirm', row({ status: 'failed', errorCode: 'execution_error', wispDispatch: 'indeterminate', wispCommandId: CMD }), WISP_UNCONFIRMED_SENTENCE],
  ['could not confirm (completed status)', row({ status: 'completed', wispDispatch: 'indeterminate', wispCommandId: CMD }), WISP_UNCONFIRMED_SENTENCE],
  ['completed', row({ status: 'completed', wispDispatch: 'dispatched', wispCommandId: CMD }), 'Wisp restarted Spooler on FRONT-DESK. Checking that it stays running.'],
  ['failed', row({ status: 'failed', errorCode: 'execution_error', wispDispatch: 'dispatched', wispCommandId: CMD }), "Wisp's restart of Spooler on FRONT-DESK failed."],
  ['expired after the decision', row({ status: 'expired' }), 'Wisp did not restart Spooler on FRONT-DESK.'],
  // D11 "then the verdict": a completed restart once the fix watch has decided.
  ['completed, held', row({ status: 'completed', wispDispatch: 'dispatched', wispCommandId: CMD, wispVerification: 'held' }), 'Wisp restarted Spooler on FRONT-DESK. It stayed running.'],
  ['completed, did not hold', row({ status: 'completed', wispDispatch: 'dispatched', wispCommandId: CMD, wispVerification: 'did_not_hold' }), 'Wisp restarted Spooler on FRONT-DESK, but it did not stay running.'],
  ['completed, unknown', row({ status: 'completed', wispDispatch: 'dispatched', wispCommandId: CMD, wispVerification: 'unknown' }), 'Wisp restarted Spooler on FRONT-DESK. Wisp could not tell whether it stayed running.'],
];

describe('wispAttemptSentence (D11)', () => {
  it.each(CASES)('%s', (_label, r, sentence) => {
    expect(wispAttemptSentence(r, names, reasonInWords)).toBe(sentence);
  });

  it('"Wisp restarted" only with a dispatched, completed attempt that has its command', () => {
    for (const [label, r] of CASES) {
      const said = `${wispAttemptTitle(r)} ${wispAttemptSentence(r, names, reasonInWords)}`;
      const restarted = r.status === 'completed' && r.wispDispatch === 'dispatched' && r.wispCommandId !== null;
      expect(/restarted/.test(said), label).toBe(restarted);
    }
    expect(wispAttemptOutcome(row({ status: 'completed', wispDispatch: 'dispatched', wispCommandId: null }))).toBe('ended');
    expect(wispAttemptOutcome(row({ status: 'completed', wispDispatch: null, wispCommandId: CMD }))).toBe('ended');
  });

  it('a restart Wisp could not confirm whose failure was learned late says the permission has ended (D11)', () => {
    const r = row({ status: 'failed', errorCode: 'execution_error', wispDispatch: 'indeterminate', wispCommandId: CMD });
    expect(wispAttemptSentence(r, names, reasonInWords, { lateFailure: true })).toBe(WISP_LATE_FAILURE_SENTENCE);
    expect(wispAttemptTitle(r, { lateFailure: true })).toBe('Wisp restart failed');
    // Only an unconfirmed attempt is ever said that way.
    const done = row({ status: 'completed', wispDispatch: 'dispatched', wispCommandId: CMD });
    expect(wispAttemptSentence(done, names, reasonInWords, { lateFailure: true })).not.toBe(WISP_LATE_FAILURE_SENTENCE);
  });

  it('a withdrawal reason this build does not know reads as "other", in words', () => {
    const said = wispAttemptSentence(row({ status: 'cancelled', errorCode: 'wisp_withdrawn:a_future_reason' }), names, (r) => `reason ${r}`);
    expect(said).toBe('Wisp did not restart Spooler on FRONT-DESK: reason other.');
  });
});

describe('words only (B25): no operation key, id or code in any sentence or title', () => {
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const CODES = ['manage_services', 'wisp_withdrawn:', 'wisp_not_delivered', 'person:', 'sample:'];
  const texts = [
    WISP_IN_PROGRESS_SENTENCE, WISP_NO_APPROVER_SENTENCE, WISP_EXPIRED_SENTENCE, WISP_UNCONFIRMED_SENTENCE, WISP_LATE_FAILURE_SENTENCE,
    wispRestartLabel(names),
    ...CASES.flatMap(([, r]) => [wispAttemptSentence(r, names, reasonInWords), wispAttemptTitle(r)]),
  ];
  it.each(texts)('%s', (text) => {
    expect(text).not.toMatch(UUID);
    for (const code of CODES) expect(text).not.toContain(code);
  });
});

describe('names and predicates', () => {
  it('names the service and the device, with plain fallbacks', () => {
    expect(wispRestartNames({ serviceName: ' Spooler ' }, { displayName: 'FRONT-DESK', hostname: 'fd-01' })).toEqual(names);
    expect(wispRestartNames({ serviceName: 'Spooler' }, { displayName: ' ', hostname: 'fd-01' }).device).toBe('fd-01');
    expect(wispRestartNames(null, null)).toEqual({ service: 'a service', device: 'the device' });
  });

  it('only a policy-decided, authorised Wisp row is an unattended attempt', () => {
    expect(isPolicyAuthorizedWispAttempt(row({}))).toBe(true);
    expect(isPolicyAuthorizedWispAttempt(row({ decidedVia: 'person' }))).toBe(false);
    expect(isPolicyAuthorizedWispAttempt(row({ triggerKind: null }))).toBe(false);
    expect(isPolicyAuthorizedWispAttempt(row({ wispUnattendedReason: 'level:ask' }))).toBe(false);
  });

  it('recognises both no-eligible-approver codes', () => {
    expect(isNoEligibleApproverCode('no_eligible_approvers')).toBe(true);
    expect(isNoEligibleApproverCode('no_eligible_approvers_site_ceiling')).toBe(true);
    expect(isNoEligibleApproverCode('wisp_record_only')).toBe(false);
    expect(isNoEligibleApproverCode(null)).toBe(false);
  });
});
