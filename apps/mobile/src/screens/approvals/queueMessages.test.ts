import { describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '../../services/approvals';
import {
  deviceListUnder,
  focusAnnouncement,
  noticeText,
  organizationLine,
  openingLine,
  pushFailedBody,
  requesterSpokenLabel,
  settledDecisionMessage,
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
    ['confirmed', '“Restart agent” was approved.'],
    ['refused', '“Restart agent” was not approved.'],
    ['declined', '“Restart agent” was denied.'],
    ['flagged', '“Restart agent” was reported as suspicious.'],
    ['decided', '“Restart agent” was already decided.'],
    ['removed', '“Restart agent” was closed, because what it was for has been removed.'],
    ['gone', '“Restart agent” is no longer waiting for a decision.'],
  ])('%s', (outcome, text) => {
    expect(noticeText({ approval, outcome, shownFor: null })).toBe(text);
    expect(noticeText({ approval, outcome, shownFor: 'b' })).toBe(`${text} This is a different request.`);
  });
});

describe('a long title', () => {
  it('is cut, so that the message leaves room for the request on screen', () => {
    const long = { ...approval, actionLabel: 'x'.repeat(300) };
    const text = noticeText({ approval: long, outcome: 'expired', shownFor: null });
    expect(text).toBe(`“${'x'.repeat(79)}…” has expired.`);
  });
});

describe('openingLine', () => {
  it('says what happens with the request that is being opened', () => {
    expect(openingLine(null, false)).toBeNull();
    expect(openingLine({ id: 'a', phase: 'loading' }, false)).toEqual({ text: 'Loading another request…', action: null });
    expect(openingLine({ id: 'a', phase: 'failed' }, false)).toEqual({ text: 'Couldn’t load another request.', action: 'retry' });
    expect(openingLine({ id: 'a', phase: 'failed' }, true)).toEqual({ text: 'Another request is waiting.', action: 'show' });
    expect(openingLine({ id: 'a', phase: 'gone' }, false)).toEqual({ text: 'That request is no longer available. This is a different request.', action: null });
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

describe('the organization is named once', () => {
  const list = { orgName: 'Example Org', devices: [], total: 2, notViewable: 2, notFound: 0 };
  it('beside the client, unless the customer tenant below has the same name', () => {
    expect(organizationLine({ orgName: 'Example Org', customerTenant: null })).toBe('Example Org');
    expect(organizationLine({ orgName: 'Example Org', customerTenant: 'Other tenant' })).toBe('Example Org');
    expect(organizationLine({ orgName: 'Example Org', customerTenant: 'example org ' })).toBeNull();
    expect(organizationLine({ orgName: null, customerTenant: null })).toBeNull();
    expect(organizationLine({ customerTenant: null })).toBeNull();
  });
  it('the devices of a removal repeat it only when it is not beside the client', () => {
    expect(deviceListUnder(list, 'Example Org')?.orgName).toBeNull();
    expect(deviceListUnder(list, null)?.orgName).toBe('Example Org');
    expect(deviceListUnder(list, 'Another Org')?.orgName).toBe('Example Org');
    expect(deviceListUnder(null, 'Example Org')).toBeNull();
    expect(deviceListUnder(undefined, 'Example Org')).toBeNull();
  });
});

describe('settledDecisionMessage', () => {
  it('does not say who decided: after a lost answer it may have been this person', () => {
    expect(settledDecisionMessage('ALREADY_DECIDED')).toBe('This request was already decided.');
    expect(settledDecisionMessage('EXPIRED')).toBe('This request expired.');
    expect(settledDecisionMessage('TARGET_REMOVED')).toContain('has been removed');
    expect(settledDecisionMessage('STEP_UP_FAILED')).toBeNull();
  });
});

describe('pushFailedBody', () => {
  it('names the settings of the phone it runs on', () => {
    expect(pushFailedBody('android')).toContain('Android settings');
    expect(pushFailedBody('android')).not.toContain('iOS');
    expect(pushFailedBody('ios')).toContain('iOS Settings');
  });
});
