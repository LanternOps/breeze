import { describe, expect, it } from 'vitest';
import { appSupportsRequesterReplyPush, REQUESTER_REPLY_PUSH_MIN_APP_VERSION } from './mobilePushReasons';

describe('appSupportsRequesterReplyPush', () => {
  it.each([null, undefined, '', 'dev', '9999.0', '9999.0.0!'])('rejects %s', (version) => {
    expect(appSupportsRequesterReplyPush(version)).toBe(false);
  });

  it('accepts the minimum and later versions only', () => {
    const minimum = REQUESTER_REPLY_PUSH_MIN_APP_VERSION;
    const [major, minor, patch] = minimum.split('.').map(Number) as [number, number, number];
    const below = patch > 0 ? [major, minor, patch - 1]
      : minor > 0 ? [major, minor - 1, 99] : [major - 1, 99, 99];
    expect(appSupportsRequesterReplyPush(below.join('.'))).toBe(false);
    expect(appSupportsRequesterReplyPush(minimum)).toBe(true);
    expect(appSupportsRequesterReplyPush([major, minor, patch + 1].join('.'))).toBe(true);
  });
});
