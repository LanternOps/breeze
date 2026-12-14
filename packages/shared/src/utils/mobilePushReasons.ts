import { semverCompare } from './semverCompare';

export const REQUESTER_REPLY_PUSH_MIN_APP_VERSION = '1.0.8'; // Matches the phone's store version.

export function appSupportsRequesterReplyPush(appVersion: string | null | undefined): boolean {
  if (typeof appVersion !== 'string') return false;
  const comparison = semverCompare(appVersion, REQUESTER_REPLY_PUSH_MIN_APP_VERSION);
  return comparison !== null && comparison >= 0;
}
