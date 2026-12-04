/**
 * One size formatter for the disk-space-over-time surfaces (#13090): the
 * device Storage card, the Storage runway list and the Hardware Lifecycle
 * report (PDF and in-app preview). Binary units labelled KB/MB/GB/TB. One
 * decimal below 1 TB; from 1 TB (2^40 bytes) two decimals so a nearly full
 * multi-terabyte drive does not read "1.8 TB / 1.8 TB". Trailing zeros are
 * trimmed. Known limit: a drive with under about 10 GB free of several TB can
 * still print the same string for used and total.
 */
const KIB = 1024;
const MIB = KIB ** 2;
const GIB = KIB ** 3;
const TIB = KIB ** 4;

/** Mirrors `DAYS_PER_MONTH` in hardwareLifecycleStorage (pinned equal by storageFormat.test.ts). */
const PACE_DAYS_PER_MONTH = 30.4375;

// en-US grouping and at most `decimals` places with trailing zeros dropped: the
// same digits the web's generic formatter printed below 1 TB ("1,023.9 GB").
const FORMATTERS = new Map<number, Intl.NumberFormat>();
function trimmed(value: number, decimals: number): string {
  let f = FORMATTERS.get(decimals);
  if (!f) {
    f = new Intl.NumberFormat('en-US', { maximumFractionDigits: decimals });
    FORMATTERS.set(decimals, f);
  }
  return f.format(value);
}

/** "238 GB", "408.5 GB", "1.82 TB", "2 TB". Non-finite, negative and zero read "0 Bytes". */
export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Bytes';
  if (bytes >= TIB) return `${trimmed(bytes / TIB, 2)} TB`;
  if (bytes >= GIB) return `${trimmed(bytes / GIB, 1)} GB`;
  if (bytes >= MIB) return `${trimmed(bytes / MIB, 1)} MB`;
  if (bytes >= KIB) return `${trimmed(bytes / KIB, 1)} KB`;
  return `${trimmed(bytes, 1)} Bytes`;
}

/** "+4.2 GB/month", "+1.25 TB/month" */
export function formatPacePerMonth(paceBytesPerDay: number): string {
  const monthly = paceBytesPerDay * PACE_DAYS_PER_MONTH;
  const sign = monthly > 0 ? '+' : monthly < 0 ? '-' : '';
  return `${sign}${formatStorageBytes(Math.abs(monthly))}/month`;
}
