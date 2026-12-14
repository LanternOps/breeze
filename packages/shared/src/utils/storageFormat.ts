/**
 * One size formatter for the disk-space-over-time surfaces (#13090): the
 * device Storage card, the Storage runway list and the Hardware Lifecycle
 * report (PDF and in-app preview). Binary units labelled KB/MB/GB/TB. One
 * decimal below 1 TB; from 1 TB (2^40 bytes) two decimals so a nearly full
 * multi-terabyte drive does not read "1.8 TB / 1.8 TB". Trailing zeros are
 * trimmed. Known limit: a drive with under about 10 GB free of several TB can
 * still print the same string for used and total.
 *
 * Digits follow an optional BCP 47 `locale` (default `en-US`, what the PDF
 * uses; the web passes the console's formatting locale). Unit labels stay
 * English.
 */
const KIB = 1024;
const MIB = KIB ** 2;
const GIB = KIB ** 3;
const TIB = KIB ** 4;

/** The month length every pace figure uses: the card, the runway list and the report. */
export const DAYS_PER_MONTH = 30.4375;

const DEFAULT_LOCALE = 'en-US';
const FORMATTERS = new Map<string, Intl.NumberFormat>();

function numberFormat(locale: string, decimals: number): Intl.NumberFormat {
  const key = `${locale}|${decimals}`;
  let f = FORMATTERS.get(key);
  if (!f) {
    try {
      f = new Intl.NumberFormat(locale, { maximumFractionDigits: decimals });
    } catch {
      // An invalid tag must not take a page down; fall back to the default.
      f = new Intl.NumberFormat(DEFAULT_LOCALE, { maximumFractionDigits: decimals });
    }
    FORMATTERS.set(key, f);
  }
  return f;
}

/** "238 GB", "408.5 GB", "1.82 TB", "2 TB". Non-finite, negative and zero read "0 Bytes". */
export function formatStorageBytes(bytes: number, locale: string = DEFAULT_LOCALE): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Bytes';
  if (bytes >= TIB) return `${numberFormat(locale, 2).format(bytes / TIB)} TB`;
  if (bytes >= GIB) return `${numberFormat(locale, 1).format(bytes / GIB)} GB`;
  if (bytes >= MIB) return `${numberFormat(locale, 1).format(bytes / MIB)} MB`;
  if (bytes >= KIB) return `${numberFormat(locale, 1).format(bytes / KIB)} KB`;
  return `${numberFormat(locale, 1).format(bytes)} Bytes`;
}

/** "+4.2 GB/month", "+1.25 TB/month" */
export function formatPacePerMonth(paceBytesPerDay: number, locale: string = DEFAULT_LOCALE): string {
  const monthly = paceBytesPerDay * DAYS_PER_MONTH;
  const sign = monthly > 0 ? '+' : monthly < 0 ? '-' : '';
  return `${sign}${formatStorageBytes(Math.abs(monthly), locale)}/month`;
}
