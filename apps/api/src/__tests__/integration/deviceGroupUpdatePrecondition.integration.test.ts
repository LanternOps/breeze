/**
 * `PATCH /groups/:id` with an expected `updatedAt` (#13450 item 1), against
 * real Postgres as `breeze_app`.
 *
 *   1. A group the database stamped (`defaultNow()`, microseconds) matches the
 *      millisecond `updatedAt` the API answered with: the client's copy is
 *      enough to save.
 *   2. A stale `expectedUpdatedAt` answers 409 GROUP_CHANGED and changes
 *      nothing: not the row, not its members.
 *   3. Two saves sent against the same `updatedAt` at the same time: one
 *      saves, the other is refused (the compare is the UPDATE's own predicate).
 *   4. Omitted, the save behaves as it always has.
 *   5. A partner-owned group takes the same precondition.
 *   6. The save path's own UPDATE refuses a stale time, for a caller that
 *      read the group before another save committed (no route check first).
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from '@breeze/shared';

import { withDbAccessContext } from '../../db';
import type { FilterConditionGroup } from '../../services/filterEngine';
import { createAccessToken } from '../../services/jwt';
import { updateOrgDeviceGroup, updatePartnerDeviceGroup, type DeviceGroupRow, type OrgDeviceGroupRow } from '../../services/deviceGroupSave';
import { buildDbAccessContext, type AuthContext } from '../../middleware/auth';
import { assignUserToPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { WEB_RULE, WINDOWS_RULE, call, confirmReview, ctxFor, groupRow, members, HAS_DB, setup, sorted, unique } from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);

describe('PATCH /groups/:id expectedUpdatedAt', () => {
  runDb('saves when expectedUpdatedAt is the updatedAt the API answered with, for a row the database stamped', async () => {
    const f = await setup();
    const created = await call(f, 'POST', '/groups', { name: unique('fresh'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    expect(created.status).toBe(201);

    // A hostname rule is reviewed and an OS rule is not: the save puts the group into review.
    const saved = await call(f, 'PATCH', `/groups/${created.body.data.id}`, {
      filterConditions: WEB_RULE,
      expectedUpdatedAt: created.body.data.updatedAt,
      confirmReviewChange: await confirmReview([created.body.data.id], 'enter'),
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data.filterConditions).toEqual(WEB_RULE);
    expect(saved.body.data.updatedAt).not.toBe(created.body.data.updatedAt);
    expect(await members(created.body.data.id)).toEqual(sorted([f.web1, f.web2]));
  });

  runDb('answers 409 GROUP_CHANGED for a stale expectedUpdatedAt and changes nothing', async () => {
    const f = await setup();
    const created = await call(f, 'POST', '/groups', { name: unique('stale'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    const id = created.body.data.id as string;
    const first = await call(f, 'PATCH', `/groups/${id}`, { name: unique('renamed'), expectedUpdatedAt: created.body.data.updatedAt });
    expect(first.status).toBe(200);
    const before = await groupRow(id);

    const stale = await call(f, 'PATCH', `/groups/${id}`, {
      name: unique('lost'),
      filterConditions: WEB_RULE,
      expectedUpdatedAt: created.body.data.updatedAt,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe(ERROR_CODES.GROUP_CHANGED);

    const after = await groupRow(id);
    expect(after).toEqual(before);
    expect(await members(id)).toEqual(sorted([f.web1, f.web2, f.db1]));
  });

  runDb('saves exactly one of two concurrent saves sent against the same updatedAt', async () => {
    const f = await setup();
    const created = await call(f, 'POST', '/groups', { name: unique('race'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    const id = created.body.data.id as string;
    const expectedUpdatedAt = created.body.data.updatedAt as string;
    const confirmReviewChange = await confirmReview([id], 'enter');

    const [a, b] = await Promise.all([
      call(f, 'PATCH', `/groups/${id}`, { name: unique('a'), filterConditions: WEB_RULE, expectedUpdatedAt, confirmReviewChange }),
      call(f, 'PATCH', `/groups/${id}`, { name: unique('b'), expectedUpdatedAt }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? a : b;
    const loser = a.status === 200 ? b : a;
    expect(loser.body.code).toBe(ERROR_CODES.GROUP_CHANGED);
    expect((await groupRow(id))!.name).toBe(winner.body.data.name);
  });

  runDb('the save path refuses a stale expectedUpdatedAt in its UPDATE, after the caller read the group', async () => {
    const f = await setup();
    const created = await call(f, 'POST', '/groups', { name: unique('direct'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    const id = created.body.data.id as string;
    const readBefore = (await groupRow(id)) as OrgDeviceGroupRow;
    const other = await call(f, 'PATCH', `/groups/${id}`, { name: unique('other') });
    expect(other.status).toBe(200);
    const afterOther = await groupRow(id);

    const saved = await withDbAccessContext(ctxFor(f.auth), () => updateOrgDeviceGroup(
      readBefore,
      { filterConditions: WEB_RULE as FilterConditionGroup },
      { expectedUpdatedAt: readBefore.updatedAt.toISOString() },
    ));
    expect(saved.ok).toBe(false);
    if (!saved.ok) {
      expect(saved.refusal.status).toBe(409);
      expect(saved.refusal.body.code).toBe(ERROR_CODES.GROUP_CHANGED);
    }
    expect(await groupRow(id)).toEqual(afterOther);
    expect(await members(id)).toEqual(sorted([f.web1, f.web2, f.db1]));
  });

  runDb('saves as before when expectedUpdatedAt is omitted', async () => {
    const f = await setup();
    const created = await call(f, 'POST', '/groups', { name: unique('omitted'), type: 'dynamic', filterConditions: WINDOWS_RULE });
    const id = created.body.data.id as string;
    expect((await call(f, 'PATCH', `/groups/${id}`, { name: unique('one') })).status).toBe(200);
    const second = await call(f, 'PATCH', `/groups/${id}`, { filterConditions: WEB_RULE, confirmReviewChange: await confirmReview([id], 'enter') });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(await members(id)).toEqual(sorted([f.web1, f.web2]));
  });

  runDb('a partner-owned group takes the same precondition', async () => {
    const f = await setup();
    const user = await createUser({ partnerId: f.env.partner.id, email: `${randomUUID()}@example.com` });
    const role = await createRole({ scope: 'partner', partnerId: f.env.partner.id });
    await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
    await assignUserToPartner(user.id, f.env.partner.id, role.id, 'all');
    const partnerToken = await createAccessToken({
      sub: user.id, email: user.email, roleId: role.id, scope: 'partner',
      orgId: null, partnerId: f.env.partner.id, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
    const asPartner = { ...f, token: partnerToken };

    const created = await call(asPartner, 'POST', '/groups', {
      name: unique('partner'), ownerScope: 'partner', type: 'dynamic', filterConditions: WINDOWS_RULE,
    });
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;
    const first = await call(asPartner, 'PATCH', `/groups/${id}`, { name: unique('p1'), expectedUpdatedAt: created.body.data.updatedAt });
    expect(first.status).toBe(200);
    const before = await groupRow(id);

    const stale = await call(asPartner, 'PATCH', `/groups/${id}`, { name: unique('p2'), expectedUpdatedAt: created.body.data.updatedAt });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe(ERROR_CODES.GROUP_CHANGED);
    expect(await groupRow(id)).toEqual(before);

    // The save path's own UPDATE, for a caller that read the group before the rename committed.
    const readBefore = { ...before! } as DeviceGroupRow;
    const renamed = await call(asPartner, 'PATCH', `/groups/${id}`, { name: unique('p3') });
    expect(renamed.status).toBe(200);
    const afterRename = await groupRow(id);
    const partnerAuth = { scope: 'partner', partnerId: f.env.partner.id, partnerOrgAccess: 'all' } as Pick<AuthContext, 'scope' | 'partnerId' | 'partnerOrgAccess'>;
    const ctx = buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: [f.env.organization.id], partnerId: f.env.partner.id, userId: user.id });
    const direct = await withDbAccessContext(ctx, () => updatePartnerDeviceGroup(
      partnerAuth, readBefore, { name: unique('p4') }, {}, readBefore.updatedAt.toISOString(),
    ));
    expect(direct.ok).toBe(false);
    if (!direct.ok) {
      expect(direct.refusal.status).toBe(409);
      expect(direct.refusal.body.code).toBe(ERROR_CODES.GROUP_CHANGED);
    }
    expect(await groupRow(id)).toEqual(afterRename);
  });

  runDb('refuses a malformed expectedUpdatedAt with 400', async () => {
    const f = await setup();
    const created = await call(f, 'POST', '/groups', { name: unique('bad'), type: 'static' });
    const res = await call(f, 'PATCH', `/groups/${created.body.data.id}`, { name: unique('x'), expectedUpdatedAt: 'yesterday' });
    expect(res.status).toBe(400);
  });
});
