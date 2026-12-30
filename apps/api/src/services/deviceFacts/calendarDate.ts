/**
 * Whether a text that `Date.parse` read names a day that exists. `Date.parse`
 * reads "2026-02-30", in every way of writing it, as 2 March; a filter on that
 * would compare with a day nobody asked for.
 *
 * The filter engine has its own check for the catalog's date columns
 * (`readsAsDateTime`, which also reads what Postgres alone takes). This one
 * answers only for texts `Date.parse` took, and in all of its forms: year first
 * or last, months by number or by name, a time before or after.
 */
const MONTH_NAME = /(?<![a-z])(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** A time of day, or a zone written like one: no part of the date. */
const CLOCK = /\d{1,2}(?::\d{2}(?:\.\d+)?)+/g;

/** `time` is what `Date.parse(text)` returned, a number. */
export function namesRealDay(text: string, time: number): boolean {
  const numbers = (text.replace(CLOCK, ' ').match(/\d+/g) ?? []).map((digits) => ({ n: Number(digits), isYear: digits.length > 2 || Number(digits) > 31 }));
  const name = MONTH_NAME.exec(text);
  let month: number;
  let day: number | undefined;
  if (name) {
    month = MONTHS.indexOf(name[1]!.toLowerCase()) + 1;
    day = numbers.find(({ isYear }) => !isYear)?.n;
  } else {
    // Year, month, day; or month, day, year.
    const [first, second] = numbers[0]?.isYear ? numbers.slice(1) : numbers;
    month = first?.n ?? 1;
    day = second?.n;
  }
  // No day named ("2026-12"): it is the first.
  if (day === undefined) return true;
  // Only February asks for the year, and a day rolled out of February stays in it.
  // 2000 + n: a year below 100 is no year of the 1900s here, and leap years repeat every 400.
  const year = 2000 + (new Date(time).getUTCFullYear() % 400);
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}
