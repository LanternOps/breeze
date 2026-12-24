import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { i18n } from '@/lib/i18n';
import { REFUSAL_TEXTS, classifyOrgMemberRefusal, orgMemberFriendly } from './orgMemberRefusals';

/** The sources that answer for `/orgs/:orgId/users`. A line break inside a call does not split a text.
 *  A path here also needs the web rule in .github/scripts/classify-pr-paths.sh. */
const SOURCE = [
  '../../../../../api/src/routes/orgUsers.ts',
  '../../../../../api/src/routes/users.ts',
  '../../../../../api/src/routes/userMembers/invite.ts',
  '../../../../../api/src/routes/userMembers/manage.ts',
  '../../../../../api/src/routes/userMembers/shared.ts',
  '../../../../../api/src/services/membershipOutsideScope.ts',
  '../../../../../api/src/services/organizationMembershipDelegation.ts',
  '../../../../../api/src/services/roleAssignment.ts',
  '../../../../../api/src/services/userDirectory.ts',
  '../../../../../api/src/middleware/fullPartnerMembership.ts',
  '../../../../../api/src/middleware/auth.ts',
]
  .map((path) => readFileSync(resolve(__dirname, path), 'utf8'))
  .join('\n');

describe('the contract with the API source', () => {
  it.each(REFUSAL_TEXTS.map(([text]) => text))('the API still says: %s', (text) => {
    expect(SOURCE.includes(text) || SOURCE.includes(text.replaceAll("'", "\\'"))).toBe(true);
  });

  it.each(['PARTNER_MEMBER_USE_MOVE', 'MEMBER_OF_ANOTHER_ORG', 'MFA_REQUIRED'])('the API still sends %s', (code) => {
    expect(SOURCE).toContain(code);
  });
});

describe('classifyOrgMemberRefusal', () => {
  it('goes by the code when it has one of its own', () => {
    expect(classifyOrgMemberRefusal('PARTNER_MEMBER_USE_MOVE', 'anything')).toBe('partnerMember');
    expect(classifyOrgMemberRefusal('MEMBER_OF_ANOTHER_ORG', undefined)).toBe('otherOrgMember');
  });

  it('tells the two CONFLICT refusals apart', () => {
    expect(classifyOrgMemberRefusal('CONFLICT', 'User already exists in this scope')).toBe('alreadyMember');
    expect(classifyOrgMemberRefusal('CONFLICT', 'The account changed while the invite was being processed. Try again.')).toBe('inviteChanged');
  });

  it('knows nothing of a new refusal, a missing text or an inherited property name', () => {
    expect(classifyOrgMemberRefusal('CONFLICT', 'Something new')).toBeUndefined();
    expect(classifyOrgMemberRefusal(undefined, undefined)).toBeUndefined();
    expect(classifyOrgMemberRefusal('toString', undefined)).toBeUndefined();
  });
});

describe('orgMemberFriendly', () => {
  const friendly = orgMemberFriendly(i18n.getFixedT('en', 'organizations'));

  it('has a text for every refusal', () => {
    for (const [text, refusal] of REFUSAL_TEXTS) {
      expect(friendly('X', 'raw', { error: text }), refusal).toBe(i18n.t(`organizations:orgRecord.users.refusals.${refusal}`));
      expect(i18n.exists(`organizations:orgRecord.users.refusals.${refusal}`), refusal).toBe(true);
    }
  });

  it('leaves an unknown refusal to runAction', () => {
    expect(friendly('X', 'raw', { error: 'Something new' })).toBeUndefined();
    expect(friendly('X', 'raw', null)).toBeUndefined();
  });
});
