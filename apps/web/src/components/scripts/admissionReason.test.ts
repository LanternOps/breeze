import { describe, expect, it } from 'vitest';
import { i18n } from '@/lib/i18n';
import { ADMISSION_REASON_CODES, DISPATCH_REASON_CODES, admissionReasonMessage, admissionReasonsSummary, refusedTargetMessage } from './admissionReason';

const t = i18n.getFixedT('en', 'scripts');

describe('refusedTargetMessage: why one device did not run the script', () => {
  it('says a reason that the web knows in its own sentence', () => {
    expect(refusedTargetMessage(t, { admission: 'denied', reasonCode: 'site_access_denied' })).toBe("You don't have access to this device's site");
  });

  it.each([
    ['excluded', 'The server left this device out of the run'],
    ['suppressed', 'The server skipped this device'],
    ['denied', 'The server refused to run this script on this device'],
  ])('%s: says how the device was judged, and keeps a code it does not know behind that', (admission, sentence) => {
    expect(refusedTargetMessage(t, { admission })).toBe(sentence);
    expect(refusedTargetMessage(t, { admission, reasonCode: 'quota_used_up' })).toBe(`${sentence} (quota_used_up)`);
  });

  it('keeps a judgement that the web does not know visible too', () => {
    expect(refusedTargetMessage(t, { admission: 'postponed' })).toBe('The server refused to run this script on this device (postponed)');
  });
});

describe('admissionReasonMessage', () => {
  it('translates a known reason code instead of surfacing the raw token', () => {
    expect(admissionReasonMessage(t, 'script_org_mismatch')).toBe(
      'This script belongs to a different organization than the device',
    );
  });

  it('has a non-code message for every known code', () => {
    const generic = admissionReasonMessage(t, 'something_new');
    for (const code of [...ADMISSION_REASON_CODES, ...DISPATCH_REASON_CODES]) {
      const msg = admissionReasonMessage(t, code);
      expect(msg).not.toBe(code);
      expect(msg).not.toBe(generic);
      expect(msg).not.toContain('scriptExecutionModal.');
    }
  });

  it('shows the tenant-not-active sentence for a device whose organization or partner is not active', () => {
    const msg = admissionReasonMessage(t, 'tenant_inactive');
    expect(msg).toBe(i18n.getFixedT('en', 'errors')('TENANT_INACTIVE'));
    expect(msg).not.toBe(admissionReasonMessage(t, 'something_new'));
  });

  it('explains a device refused for the requester\'s own authority (#13624)', () => {
    expect(ADMISSION_REASON_CODES).toContain('requester_no_authority');
    expect(admissionReasonMessage(t, 'requester_no_authority')).toBe(
      'Your account has no partner or organization membership that lets it run scripts on this device',
    );
  });

  it('falls back to a generic sentence, never the raw code, for an unknown reason', () => {
    const msg = admissionReasonMessage(t, 'something_new');
    expect(msg).not.toContain('something_new');
    expect(msg).not.toContain('scriptExecutionModal.');
    expect(msg.length).toBeGreaterThan(10);
  });

  it('summarizes distinct refused targets as sentences, never codes', () => {
    const out = admissionReasonsSummary(t, [
      { admission: 'excluded', reasonCode: 'device_offline' },
      { admission: 'excluded', reasonCode: 'device_offline' },
      { admission: 'denied', reasonCode: 'maintenance_check_failed' },
      { admission: 'denied' },
    ]);
    expect(out).not.toMatch(/device_offline|maintenance_check_failed|denied/);
    expect(out).toContain(admissionReasonMessage(t, 'device_offline'));
    expect(out.split(admissionReasonMessage(t, 'device_offline'))).toHaveLength(2);
  });
});
