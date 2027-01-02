import '@/lib/i18n';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { browserTimezone } from '@/lib/defaultTimezone';
import AlertStaleNote from '../alerts/AlertStaleNote';
import AlertSuppressedUntil from '../alerts/AlertSuppressedUntil';
import BackupJobDataSummary from '../backup/BackupJobDataSummary';
import { DeviceTimezoneProvider } from './deviceTimezone';

const ZONE = 'Asia/Kolkata';
const PAST = '2026-03-03T20:59:00.000Z';
const FUTURE = '2099-03-03T20:59:00.000Z';
const accounting = { protectedBytes: 1, uploadedBytes: 1, reusedBytes: 0, processedBytes: null, runKind: 'incremental', fullRunReason: null } as const;
const LONG = { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } as const;

const parts: [string, () => ReactElement, string, Intl.DateTimeFormatOptions?][] = [
  ['until when an alert is suppressed', () => <AlertSuppressedUntil status="suppressed" suppressedUntil={FUTURE} />, FUTURE],
  ['the end of a suppression that has passed', () => <AlertSuppressedUntil status="suppressed" suppressedUntil={PAST} />, PAST],
  ['since when the device of an alert is offline', () => <AlertStaleNote status="active" stale deviceOfflineSince={PAST} />, PAST],
  ['when a backup was resumed', () => <BackupJobDataSummary variant="detail" accounting={accounting} resumedAt={PAST} />, PAST, LONG],
];

describe('parts that stand on the page of a device and on others', () => {
  beforeEach(() => {
    // The clock of the two zones must differ for these tests to say something.
    expect(browserTimezone()).not.toBe(ZONE);
  });

  it.each(parts)('%s: the clock of the site on the page of a device', (_name, ui, at, options) => {
    const { container } = render(<DeviceTimezoneProvider value={ZONE}>{ui()}</DeviceTimezoneProvider>);
    expect(container).toHaveTextContent(formatDateTime(at, { ...options, timeZone: ZONE }));
    expect(container).not.toHaveTextContent(formatDateTime(at, options));
  });

  it.each(parts)('%s: the clock of the browser on every other page', (_name, ui, at, options) => {
    const { container } = render(ui());
    expect(container).toHaveTextContent(formatDateTime(at, options));
  });

  it('a time that cannot be read stays as it came', () => {
    const { container } = render(<DeviceTimezoneProvider value={ZONE}><AlertStaleNote status="active" stale deviceOfflineSince="soon" /></DeviceTimezoneProvider>);
    expect(container).toHaveTextContent('soon');
  });
});
