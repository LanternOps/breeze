import { createContext, useContext } from "react";
import { useTranslation } from "react-i18next";
import { canonicalizeTimezone, wallClockIn } from "@breeze/shared";
import { browserTimezone } from "@/lib/defaultTimezone";
import "../../lib/i18n";

/**
 * The time zone of the device whose page is drawn: that of its site. Undefined
 * outside a device's page, and where the site has none: then the times are in
 * the zone of the browser.
 */
const DeviceTimezoneContext = createContext<string | undefined>(undefined);
export const DeviceTimezoneProvider = DeviceTimezoneContext.Provider;
export const useDeviceTimezone = (): string | undefined => useContext(DeviceTimezoneContext);

/** Whether a zone is another one than that of the browser, and so has to be named. */
export function isOtherZone(zone: string | undefined): boolean {
  const known = canonicalizeTimezone(zone);
  return known !== null && known !== browserTimezone();
}

/** Names the zone of the times beside it, where it is not that of the browser. */
export function DeviceZoneNote({ zone, id, testId, className = "" }: {
  zone: string | undefined;
  id?: string;
  testId?: string;
  className?: string;
}) {
  const { t } = useTranslation("devices");
  if (!isOtherZone(zone)) return null;
  return (
    <p id={id} data-testid={testId} className={`text-xs text-muted-foreground ${className}`}>
      {t("deviceLogsTab.timeZoneOfDevice", { zone: canonicalizeTimezone(zone) })}
    </p>
  );
}

/** What the clock of a zone shows at a moment, as the UTC moment with the same digits. */
function wallTime(at: number, timeZone: string): number {
  const { y, m, d, hh, mm } = wallClockIn(new Date(at), timeZone);
  // Not `Date.UTC`, which takes the years 0 to 99 for 1900 to 1999 while one is typed.
  const wall = new Date(0);
  wall.setUTCFullYear(y, m - 1, d);
  return wall.setUTCHours(hh, mm);
}

/** The `YYYY-MM-DDTHH:mm` a datetime-local input shows for a moment: the clock of the zone the rows are written in. */
export function isoToZoneInput(iso: string, timeZone: string): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const wall = new Date(wallTime(at, timeZone));
  return `${String(wall.getUTCFullYear()).padStart(4, "0")}-${wall.toISOString().slice(-19, -8)}`;
}

/** Keeps the year at four digits while it is typed. */
export const LAST_INPUT_MOMENT = "9999-12-31T23:59";

const DAY_MS = 86_400_000;

/**
 * The moment a datetime-local input names on the clock of a zone; empty while
 * it names none. As `new Date(value)` does for the browser's zone: of an hour
 * that comes twice the first one, and an hour that is skipped counts on from before it.
 */
export function zoneInputToIso(value: string, timeZone: string): string {
  const wall = Date.parse(`${value}Z`);
  if (Number.isNaN(wall)) return "";
  // With the clock as it stands a day before or a day after: they differ only around a clock change.
  const withClockOf = (at: number) => wall - (wallTime(at, timeZone) - at);
  const before = withClockOf(wall - DAY_MS);
  const after = withClockOf(wall + DAY_MS);
  const moment = [before, after].find((at) => wallTime(at, timeZone) === wall) ?? before;
  return new Date(moment).toISOString();
}

/** How far the clock of a zone is ahead of UTC at a moment, in ms. */
function zoneOffset(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  return wall - Math.floor(at / 1000) * 1000;
}

/** The first or the last moment of a day in the zone the rows are written in; undefined for no day. */
export function dayBound(day: string, edge: "start" | "end", timeZone: string): string | undefined {
  const midnight = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(midnight)) return undefined;
  // A day ends where the next one begins: some clocks change at midnight.
  const wall = edge === "start" ? midnight : midnight + DAY_MS;
  // With the clock of a day before or of a day after. A midnight that is skipped is the moment of the change.
  const before = wall - zoneOffset(wall - DAY_MS, timeZone);
  const after = wall - zoneOffset(wall + DAY_MS, timeZone);
  const start = [before, after].find((at) => at + zoneOffset(at, timeZone) === wall) ?? before;
  return new Date(edge === "start" ? start : start - 1).toISOString();
}
