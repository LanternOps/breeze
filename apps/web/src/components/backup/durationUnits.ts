import { formatNumber } from '@/lib/i18n/format';

export const unit = (value: number, name: 'day' | 'hour' | 'minute' | 'second') => formatNumber(value, { style: 'unit', unit: name, unitDisplay: 'narrow' });

/** A length of time in its two largest units, in the language of the person: "45s", "12m 3s", "17h 0m". */
export function secondsText(seconds: number): string {
  if (seconds < 60) return unit(Math.floor(seconds), 'second');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${unit(minutes, 'minute')} ${unit(Math.floor(seconds % 60), 'second')}`;
  return hoursText(minutes);
}

/** Hours and minutes; "0m" is said. */
export const hoursText = (minutes: number): string => `${unit(Math.floor(minutes / 60), 'hour')} ${unit(minutes % 60, 'minute')}`;

/** A target or an estimate in whole minutes: "45m", "2h", "2h 5m". */
export function minutesText(minutes: number): string {
  const whole = Math.round(minutes);
  if (whole < 60) return unit(whole, 'minute');
  return whole % 60 > 0 ? hoursText(whole) : unit(whole / 60, 'hour');
}
