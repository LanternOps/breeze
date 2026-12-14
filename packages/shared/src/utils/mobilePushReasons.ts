import { semverCompare } from './semverCompare';

export const REQUESTER_REPLY_PUSH_MIN_APP_VERSION = '999.0.0'; // gated off; W08-2 sets it with the store version

export function appSupportsRequesterReplyPush(appVersion: string | null | undefined): boolean {
  if (typeof appVersion !== 'string') return false;
  const comparison = semverCompare(appVersion, REQUESTER_REPLY_PUSH_MIN_APP_VERSION);
  return comparison !== null && comparison >= 0;
}
