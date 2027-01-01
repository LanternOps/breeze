import { describe, expect, it } from 'vitest';

import type { Alert } from '../../../services/api';
import { alertRowLabel, alertRowMeta, emptyIssuesText, isHandled, nothingToShow } from './alertRowCopy';

const alert = (over: Partial<Alert> = {}): Alert => ({
  id: 'a1', title: 'Disk full', message: '', severity: 'high', type: 'alert', status: 'active',
  deviceName: 'Front desk', organizationName: 'Example Org',
  acknowledged: false, createdAt: '', updatedAt: '', ...over,
});

describe('alert rows', () => {
  it('say the severity as a word, then organization and device', () => {
    expect(alertRowMeta(alert())).toBe('High · Example Org · Front desk');
  });

  it('leave out what is not known', () => {
    expect(alertRowMeta(alert({ organizationName: undefined, deviceName: undefined }))).toBe('High');
  });

  it('say the status once the alert is no longer active', () => {
    expect(alertRowMeta(alert({ status: 'resolved' }))).toBe('High · Example Org · Front desk · Resolved');
    expect(isHandled(alert({ status: 'resolved' }))).toBe(true);
    expect(isHandled(alert())).toBe(false);
    expect(isHandled(alert({ status: undefined }))).toBe(false);
  });

  it('speak all of it', () => {
    expect(alertRowLabel(alert({ severity: 'critical' }), '5m ago')).toBe(
      'Disk full, severity Critical, Example Org, Front desk, Active, 5m ago'
    );
  });
});

describe('emptyIssuesText', () => {
  it('always says what the section leaves out, and that some are open where they are', () => {
    expect(emptyIssuesText(false)).toBe('No active critical, high or medium alerts. Low and info alerts are not listed here.');
    expect(emptyIssuesText(true)).toContain('open alerts of a lower severity');
  });
});

describe('nothingToShow', () => {
  it('says that low alerts are left out', () => {
    expect(nothingToShow(null, false).detail).toContain('Low and info alerts are not listed here.');
    expect(nothingToShow('Example Org', false).title).toBe('Example Org is all clear');
  });

  it('does not call it clear while a low alert is open', () => {
    for (const org of [null, 'Example Org']) {
      const copy = nothingToShow(org, true);
      expect(copy.title).not.toMatch(/clear/i);
      expect(copy.detail).toContain('open alerts of a lower severity');
    }
  });
});
