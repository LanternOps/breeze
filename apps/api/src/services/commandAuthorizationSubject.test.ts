import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: {} }));

import { PERMISSIONS } from './permissions';
import {
  authorizationSubjectFor,
  capturedRequesterStillAuthorized,
  loadSubjectAuthorities,
  readCommandAuthorizationSubject,
  subjectStillAuthorized,
  type SubjectAuthorities,
} from './commandAuthorizationSubject';

const ORG = '22222222-2222-4222-8222-222222222222';
const SITE = '33333333-3333-4333-8333-333333333333';
const OTHER_SITE = '66666666-6666-4666-8666-666666666666';
const USER = '44444444-4444-4444-8444-444444444444';
const DEVICE = '11111111-1111-4111-8111-111111111111';
const EXECUTE = PERMISSIONS.DEVICES_EXECUTE;

describe('the stored subject', () => {
  it('holds one user id, a permission name and the session scope, nothing else', () => {
    expect(authorizationSubjectFor(USER, { permission: EXECUTE })).toEqual({
      v: 1, kind: 'user', userId: USER, permission: { resource: 'devices', action: 'execute' },
    });
  });

  it('reads back what it wrote; NULL and an unselected column are "none"', () => {
    const subject = authorizationSubjectFor(USER, { permission: EXECUTE, scope: 'partner' });
    expect(readCommandAuthorizationSubject(JSON.parse(JSON.stringify(subject)))).toEqual({ kind: 'subject', subject });
    expect(readCommandAuthorizationSubject(null)).toEqual({ kind: 'none' });
    expect(readCommandAuthorizationSubject(undefined)).toEqual({ kind: 'none' });
  });

  it.each([
    ['a later version', { v: 2, kind: 'user', userId: USER, permission: EXECUTE }],
    ['an unknown kind', { v: 1, kind: 'api_key', userId: USER, permission: EXECUTE }],
    ['a user id that is not a uuid', { v: 1, kind: 'user', userId: "x'); --", permission: EXECUTE }],
    ['an unknown session scope', { v: 1, kind: 'user', userId: USER, permission: EXECUTE, scope: 'galaxy' }],
    ['no permission', { v: 1, kind: 'user', userId: USER }],
    ['an empty object', {}],
    ['a string', 'user'],
  ])('%s is unreadable, never "none"', (_label, raw) => {
    expect(readCommandAuthorizationSubject(raw)).toEqual({ kind: 'unreadable' });
  });
});

describe('subjectStillAuthorized', () => {
  const partner = (over: Record<string, unknown> = {}) => ({
    permissions: [{ resource: 'devices', action: 'execute' }],
    partnerId: null, orgId: ORG, roleId: 'r1', scope: 'partner' as const, orgAccess: 'all' as const,
    ...over,
  });
  const inOrg = (over: Record<string, unknown> = {}) => ({
    permissions: [{ resource: 'devices', action: 'execute' }],
    partnerId: null, orgId: ORG, roleId: 'r2', scope: 'organization' as const,
    ...over,
  });
  const authorities = (memberships: unknown[], platformAdmin = false): SubjectAuthorities => ({
    orgId: ORG, siteId: SITE, requesters: new Map([[USER, { platformAdmin, memberships: memberships as never }]]),
  });
  const subject = authorizationSubjectFor(USER, { permission: EXECUTE });

  it('a partner session is judged on the partner role while there is one, then on what is left', () => {
    const fromPartner = authorizationSubjectFor(USER, { permission: EXECUTE, scope: 'partner' });
    const cut = partner({ permissions: [] });
    expect(subjectStillAuthorized(authorities([inOrg(), cut]), fromPartner)).toBe(false);
    expect(subjectStillAuthorized(authorities([inOrg({ permissions: [] }), partner()]), fromPartner)).toBe(true);
    expect(subjectStillAuthorized(authorities([inOrg()]), fromPartner)).toBe(true);
    // Any other session may be either role's: one that grants it is enough.
    expect(subjectStillAuthorized(authorities([inOrg(), cut]), subject)).toBe(true);
  });

  it.each([
    ['a partner role with the permission', [partner()], true],
    ['a partner role without it', [partner({ permissions: [{ resource: 'devices', action: 'read' }] })], false],
    ['a wildcard role', [partner({ permissions: [{ resource: '*', action: '*' }] })], true],
    ['partner access to no org', [partner({ orgAccess: 'none' })], false],
    ['selected orgs without this one', [partner({ orgAccess: 'selected', allowedOrgIds: [] })], false],
    ['selected orgs with this one', [partner({ orgAccess: 'selected', allowedOrgIds: [ORG] })], true],
    ['an org role limited to another site', [inOrg({ allowedSiteIds: [OTHER_SITE] })], false],
    ['an org role limited to this site', [inOrg({ allowedSiteIds: [SITE] })], true],
    ['an org role limited to no site', [inOrg({ allowedSiteIds: [] })], false],
    ['a narrower org role beside a partner role that still holds it', [inOrg({ permissions: [] }), partner()], true],
    ['two roles that each lack it', [inOrg({ permissions: [] }), partner({ permissions: [] })], false],
    ['no membership left', [], false],
  ])('%s → %s', (_label, memberships, expected) => {
    expect(subjectStillAuthorized(authorities(memberships), subject)).toBe(expected);
  });

  it('a platform admin with no membership acts on the flag; with one, the membership governs', () => {
    expect(subjectStillAuthorized(authorities([], true), subject)).toBe(true);
    expect(subjectStillAuthorized(authorities([partner({ permissions: [] })], true), subject)).toBe(false);
  });

  it('a requester the read did not return holds nothing', () => {
    expect(subjectStillAuthorized({ orgId: ORG, siteId: SITE, requesters: new Map() }, subject)).toBe(false);
  });
});

describe('loadSubjectAuthorities: an unusable answer is a fault, never an empty one', () => {
  const reader = (rows: unknown[]) => {
    const execute = vi.fn(async (_q: unknown) => rows);
    return { execute, reader: { transaction: async (fn: (sp: unknown) => unknown) => fn({ execute }) } as never };
  };

  it('one statement for any number of requesters', async () => {
    const r = reader([{ org_id: ORG, site_id: SITE, requesters: { [USER]: { platformAdmin: false, memberships: [
      { scope: 'partner', roleId: 'r1', orgAccess: 'selected', allowedOrgIds: [ORG], allowedSiteIds: null, permissions: [EXECUTE] },
    ] } } }]);
    const got = await loadSubjectAuthorities(r.reader, DEVICE, [USER, OTHER_SITE, DEVICE]);
    expect(r.execute).toHaveBeenCalledTimes(1);
    expect(got.requesters.get(USER)?.memberships).toHaveLength(1);
    expect(subjectStillAuthorized(got, authorizationSubjectFor(USER, { permission: EXECUTE }))).toBe(true);
  });

  it.each([
    ['the device row is not visible', []],
    ['the resolver refused to answer', [{ org_id: ORG, site_id: SITE, requesters: null }]],
    ['a membership it cannot read', [{ org_id: ORG, site_id: SITE, requesters: { [USER]: { platformAdmin: false, memberships: [{ scope: 'galaxy' }] } } }]],
    ['a requester entry it cannot read', [{ org_id: ORG, site_id: SITE, requesters: { [USER]: { memberships: 'none' } } }]],
  ])('throws when %s', async (_label, rows) => {
    await expect(loadSubjectAuthorities(reader(rows).reader, DEVICE, [USER])).rejects.toThrow();
  });
});

describe('capturedRequesterStillAuthorized: for a follow-up the server pushes itself', () => {
  const reader = (permissions: unknown[]) => {
    const execute = vi.fn(async (_q: unknown) => [{ org_id: ORG, site_id: SITE, requesters: { [USER]: { platformAdmin: false, memberships: [
      { scope: 'partner', roleId: 'r1', orgAccess: 'all', allowedOrgIds: null, allowedSiteIds: null, permissions },
    ] } } }]);
    return { execute, reader: { transaction: async (fn: (sp: unknown) => unknown) => fn({ execute }) } as never };
  };
  const subject = authorizationSubjectFor(USER, { permission: EXECUTE });

  it('answers for a captured requester', async () => {
    expect(await capturedRequesterStillAuthorized(reader([EXECUTE]).reader, DEVICE, subject)).toBe(true);
    expect(await capturedRequesterStillAuthorized(reader([]).reader, DEVICE, subject)).toBe(false);
  });

  it('no captured requester: yes, without a statement', async () => {
    const r = reader([]);
    expect(await capturedRequesterStillAuthorized(r.reader, DEVICE, null)).toBe(true);
    expect(r.execute).not.toHaveBeenCalled();
  });

  it('a subject it cannot read is a fault, not an answer', async () => {
    await expect(capturedRequesterStillAuthorized(reader([EXECUTE]).reader, DEVICE, { v: 2 })).rejects.toThrow();
  });
});
