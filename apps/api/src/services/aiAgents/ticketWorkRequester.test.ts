import { describe, expect, it } from 'vitest';
import { isRequesterComment, type RequesterCommentFacts } from './ticketWorkRequester';

const C_REQ = '11111111-1111-4111-8111-111111111111';
const C_CC = '22222222-2222-4222-8222-222222222222';
const U = '33333333-3333-4333-8333-333333333333';
const R = '44444444-4444-4444-8444-444444444444';
const P1 = '55555555-5555-4555-8555-555555555555';
const P2 = '66666666-6666-4666-8666-666666666666';

const base: RequesterCommentFacts = {
  comment: {
    originPrincipalKind: 'user', authorType: 'email', agentRunId: null, isPublic: true, deletedAt: null,
    userId: null, portalUserId: null, senderContactId: C_REQ, portalUserContactId: null,
  },
  ticket: { requesterVerification: 'matched_contact', submittedBy: null, requesterContactId: C_REQ },
};
const withComment = (over: Partial<RequesterCommentFacts['comment']>, ticket: Partial<RequesterCommentFacts['ticket']> = {}): RequesterCommentFacts => ({
  comment: { ...base.comment, ...over },
  ticket: { ...base.ticket, ...ticket },
});

describe('isRequesterComment', () => {
  it('the verified requester replying by email', () => {
    expect(isRequesterComment(base)).toBe(true);
  });

  it.each<[string, RequesterCommentFacts]>([
    ['a Cc participant (another contact)', withComment({ senderContactId: C_CC })],
    ['an unauthenticated or unknown sender (no stamp)', withComment({ senderContactId: null })],
    ['a requester auto-created by email and not confirmed', withComment({}, { requesterVerification: 'created_contact' })],
    ['a ticket whose requester changed (none)', withComment({}, { requesterVerification: 'none' })],
    ['a ticket with no recorded verification', withComment({}, { requesterVerification: null })],
    ['a staff-selected requester', withComment({}, { requesterVerification: 'staff_selected' })],
    ['staff', withComment({ userId: U })],
    ['a private comment', withComment({ isPublic: false })],
    ['a deleted comment', withComment({ deletedAt: new Date() })],
    ['an AI note', withComment({ originPrincipalKind: 'ai_agent', agentRunId: R })],
    ['a human-origin row carrying a run id', withComment({ agentRunId: R })],
    ['a ticket with no requester contact', withComment({}, { requesterContactId: null })],
  ])('refuses %s', (_n, facts) => {
    expect(isRequesterComment(facts)).toBe(false);
  });

  it('an emailed comment with only a portal-user id (no contact stamp) is not trusted', () => {
    expect(isRequesterComment(withComment(
      { senderContactId: null, portalUserId: P1 },
      { requesterVerification: 'portal_user', submittedBy: P1, requesterContactId: null },
    ))).toBe(false);
  });

  it('an emailed comment from the submitting portal user counts when its contact stamp is that user\'s contact', () => {
    expect(isRequesterComment(withComment(
      { senderContactId: C_CC, portalUserId: P1, portalUserContactId: C_CC },
      { requesterVerification: 'portal_user', submittedBy: P1, requesterContactId: null },
    ))).toBe(true);
  });

  it('an emailed comment whose stamp is another contact than its portal user\'s is not trusted', () => {
    expect(isRequesterComment(withComment(
      { senderContactId: C_REQ, portalUserId: P1, portalUserContactId: C_CC },
      { requesterVerification: 'portal_user', submittedBy: P1, requesterContactId: null },
    ))).toBe(false);
  });

  it('the requester replying in the portal (submitted_by)', () => {
    expect(isRequesterComment(withComment(
      { authorType: 'portal', senderContactId: null, portalUserId: P1 },
      { requesterVerification: 'portal_user', submittedBy: P1, requesterContactId: null },
    ))).toBe(true);
  });

  it('the requester contact replying in the portal through its portal login', () => {
    expect(isRequesterComment(withComment(
      { authorType: 'portal', senderContactId: null, portalUserId: P2, portalUserContactId: C_REQ },
      { requesterVerification: 'matched_contact', submittedBy: null, requesterContactId: C_REQ },
    ))).toBe(true);
  });

  it('another portal user of the same org is not the requester', () => {
    expect(isRequesterComment(withComment(
      { authorType: 'portal', senderContactId: null, portalUserId: P2, portalUserContactId: C_CC },
      { requesterVerification: 'portal_user', submittedBy: P1, requesterContactId: C_REQ },
    ))).toBe(false);
  });

  it('a portal comment on an unverified ticket is refused even from the submitter', () => {
    expect(isRequesterComment(withComment(
      { authorType: 'portal', senderContactId: null, portalUserId: P1 },
      { requesterVerification: 'none', submittedBy: P1, requesterContactId: null },
    ))).toBe(false);
  });
});
