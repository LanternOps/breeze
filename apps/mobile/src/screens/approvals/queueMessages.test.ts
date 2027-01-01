import { describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '../../services/approvals';
import {
  focusAnnouncement,
  noticeText,
  openingLine,
  pushFailedBody,
  requesterSpokenLabel,
  type NoticeOutcome,
} from './queueMessages';

const approval = {
  actionLabel: 'Restart agent',
  actionToolName: 'restart_agent',
  actionArguments: {},
} as unknown as ApprovalRequest;

describe('noticeText', () => {
  it.each<[NoticeOutcome, string]>([
    ['approved', '“Restart agent” was already approved.'],
    ['denied', '“Restart agent” was already denied.'],
    ['expired', '“Restart agent” has expired.'],
    ['reported', '“Restart agent” was already reported as suspicious.'],
    ['gone', '“Restart agent” is no longer waiting for a decision.'],
  ])('%s', (outcome, text) => {
    expect(noticeText({ approval, outcome, shownFor: null })).toBe(text);
    expect(noticeText({ approval, outcome, shownFor: 'b' })).toBe(`${text} This is a different request.`);
  });
});

describe('openingLine', () => {
  it('says what happens with the request that is being opened', () => {
    expect(openingLine(null, false)).toBeNull();
    expect(openingLine({ id: 'a', phase: 'loading' }, false)).toEqual({ text: 'Loading another request…', action: null });
    expect(openingLine({ id: 'a', phase: 'failed' }, false)).toEqual({ text: 'Couldn’t load another request.', action: 'retry' });
    expect(openingLine({ id: 'a', phase: 'failed' }, true)).toEqual({ text: 'Another request is waiting.', action: 'show' });
    expect(openingLine({ id: 'a', phase: 'gone' }, false)).toEqual({ text: 'That request is no longer available.', action: null });
  });
});

describe('focusAnnouncement', () => {
  it('names the request now on screen, after what happened to the other', () => {
    expect(focusAnnouncement('Reset password', null)).toBe('Now showing: Reset password');
    expect(focusAnnouncement('Reset password', 'X has expired.')).toBe('X has expired. Now showing: Reset password');
  });
});

describe('requesterSpokenLabel', () => {
  it('names the organization, and says nothing of one when there is no name', () => {
    expect(requesterSpokenLabel('Example client', 'Example Org', 'WS-1', '3:12 AM'))
      .toBe('Requested by Example client, for Example Org, from WS-1, 3:12 AM');
    expect(requesterSpokenLabel('Example client', null, null, '3:12 AM'))
      .toBe('Requested by Example client, 3:12 AM');
  });
});

describe('pushFailedBody', () => {
  it('names the settings of the phone it runs on', () => {
    expect(pushFailedBody('android')).toContain('Android settings');
    expect(pushFailedBody('android')).not.toContain('iOS');
    expect(pushFailedBody('ios')).toContain('iOS Settings');
  });
});
