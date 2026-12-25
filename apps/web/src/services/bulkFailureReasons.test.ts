import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));

import { i18n } from '@/lib/i18n';
import germanErrors from '@/locales/de-DE/errors.json';
import germanDevices from '@/locales/de-DE/devices.json';
import { purgeSkipReason } from '@/components/devices/purgeSkipReason';
import {
  summarizeBulkCommandFailures,
  summarizeBulkWakeFailures,
  type BulkCommandFailed,
  type BulkWakeFailed,
} from './deviceActions';

const fail = (code: string, deviceId = 'd') => ({ deviceId, code, message: 'English text of the server' });
const RAW_CODE = /[A-Z]{3,}_[A-Z_]+/;

async function german() {
  i18n.addResourceBundle('de-DE', 'errors', germanErrors, true, true);
  i18n.addResourceBundle('de-DE', 'devices', germanDevices, true, true);
  await i18n.changeLanguage('de-DE');
}

describe('why devices of a bulk action failed', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('says a code with a text in that text, with its count, and never the code', () => {
    const out = summarizeBulkCommandFailures(
      [fail('BITLOCKER_SUSPEND_DELAY'), fail('BITLOCKER_SUSPEND_DELAY')] as unknown as BulkCommandFailed[],
    );
    expect(out).toBe(`${i18n.t('errors:BITLOCKER_SUSPEND_DELAY')} (2)`);
  });

  it('says one general sentence for every code without a text', () => {
    const out = summarizeBulkCommandFailures(
      [fail('NOT_KNOWN_HERE'), fail('ANOTHER_NEW_ONE'), fail('TARGET_NOT_FOUND')] as unknown as BulkCommandFailed[],
    );
    expect(out).toBe('1 not found or access denied; The command could not be sent to the device. (2)');
  });

  it('is in the language of the user', async () => {
    await german();
    const out = summarizeBulkCommandFailures([
      'TARGET_NOT_FOUND', 'SITE_ACCESS_DENIED', 'DECOMMISSIONED', 'INSERT_FAILED', 'CANCELLED', 'BITLOCKER_SUSPEND_DELAY', 'NOT_KNOWN_HERE',
    ].map((code) => fail(code)) as unknown as BulkCommandFailed[]);
    expect(out).toContain(germanErrors.BITLOCKER_SUSPEND_DELAY);
    expect(out).toContain('1 nicht gefunden oder Zugriff verweigert');
    expect(out).not.toMatch(RAW_CODE);
    expect(out).not.toMatch(/denied|cannot|removed|queued|server|error/);
  });

  it('does the same for waking devices and for a permanent delete', async () => {
    await german();
    expect(summarizeBulkWakeFailures([fail('TRUST_PROBATION')] as unknown as BulkWakeFailed[]))
      .toBe(`1 ${germanDevices.devicesPage.wakeSkipReasons.other}`);
    expect(purgeSkipReason('TENANT_INACTIVE')).toBe(germanErrors.TENANT_INACTIVE);
    expect(purgeSkipReason('NOT_KNOWN_HERE')).toBe(germanDevices.devicesPage.purgeSkipReasons.other);
    expect(purgeSkipReason('UNINSTALL_PENDING')).toBe(germanDevices.devicesPage.purgeSkipReasons.uninstallPending);
  });
});
