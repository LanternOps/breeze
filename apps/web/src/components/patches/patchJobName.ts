import { formatDateTime } from '@/lib/dateTimeFormat';

const RAW_TIME_SUFFIX = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** A job's name as shown: the server ends the names it makes with a UTC timestamp, which reads as the user's own date here. */
export function patchJobName(name: string): string {
  return name.replace(RAW_TIME_SUFFIX, (time) => formatDateTime(time));
}
