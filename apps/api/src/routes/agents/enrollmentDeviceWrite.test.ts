import { describe, expect, it } from 'vitest';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { freshDeviceValues, mintEnrollmentCredentials, reenrollDeviceSet, withheldReenrollmentRole, type EnrollBody } from './enrollmentDeviceWrite';

// Both enrollment paths (org key and deploy key) rewrite an existing row with
// reenrollDeviceSet, so the role rule is pinned here once for both.

const body = (deviceRole?: string) => ({
  enrollmentKey: 'k',
  hostname: 'host-1',
  osType: 'windows',
  osVersion: '11',
  architecture: 'amd64',
  agentVersion: '1.0.0',
  ...(deviceRole ? { deviceRole } : {}),
}) as unknown as EnrollBody;

function reenrollSet(existing: { deviceRole: string; deviceRoleSource: string }, reported?: string) {
  return reenrollDeviceSet({ data: body(reported), credentials: mintEnrollmentCredentials(), enrollmentIp: null, existing });
}

describe('re-enrollment device role', () => {
  it.each([
    ['server', 'auto', 'workstation'],
    ['server', 'auto', undefined],
    ['workstation', 'auto', 'server'],
    ['unknown', 'auto', 'server'],
  ])('keeps the stored role %s (%s) when the new install reports %s', (deviceRole, deviceRoleSource, reported) => {
    const set = reenrollSet({ deviceRole, deviceRoleSource }, reported);
    expect(set).not.toHaveProperty('deviceRole');
    expect(set).not.toHaveProperty('deviceRoleSource');
    expect(withheldReenrollmentRole({ deviceRole, deviceRoleSource }, body(reported))).toEqual({
      from: deviceRole,
      reported: reported ?? 'unknown',
    });
  });

  it.each(['manual', 'discovery', 'ai'])('keeps a role set by %s, and withholds nothing', (deviceRoleSource) => {
    const set = reenrollSet({ deviceRole: 'workstation', deviceRoleSource }, 'nas');
    expect(set).not.toHaveProperty('deviceRole');
    expect(set).not.toHaveProperty('deviceRoleSource');
    expect(withheldReenrollmentRole({ deviceRole: 'workstation', deviceRoleSource }, body('nas'))).toBeNull();
  });

  // The role was decided from a read taken before the transaction, without a
  // lock. The UPDATE writes it only while the row still holds that role, set
  // by the agent; a role an operator set in between is kept.
  const guardedRole = (value: unknown) => {
    expect(value).toBeInstanceOf(SQL);
    const query = new PgDialect().sqlToQuery(value as SQL);
    return { sql: query.sql.replace(/\s+/g, ' ').trim().toLowerCase(), params: query.params };
  };
  const GUARDED_ROLE_SQL =
    `case when "devices"."device_role_source" = 'auto' and "devices"."device_role" is not distinct from $1 then $2 else "devices"."device_role" end`;

  it('applies a change between roles outside the server role, only while the row still holds the role it was decided from', () => {
    const changed = reenrollSet({ deviceRole: 'workstation', deviceRoleSource: 'auto' }, 'nas');
    expect(guardedRole(changed.deviceRole)).toEqual({ sql: GUARDED_ROLE_SQL, params: ['workstation', 'nas'] });
    // The source stays 'auto' either way: the role is written only while it is 'auto'.
    expect(changed).not.toHaveProperty('deviceRoleSource');

    const unreported = reenrollSet({ deviceRole: 'workstation', deviceRoleSource: 'auto' });
    expect(guardedRole(unreported.deviceRole)).toEqual({ sql: GUARDED_ROLE_SQL, params: ['workstation', 'unknown'] });
  });

  it('a server re-enrolling as a server writes nothing new and withholds nothing', () => {
    const set = reenrollSet({ deviceRole: 'server', deviceRoleSource: 'auto' }, 'server');
    expect(set.deviceRole ?? 'server').toBe('server');
    expect(withheldReenrollmentRole({ deviceRole: 'server', deviceRoleSource: 'auto' }, body('server'))).toBeNull();
  });

  it('a new device still takes the role its agent reports first', () => {
    const values = freshDeviceValues({
      data: body('server'), credentials: mintEnrollmentCredentials(), enrollmentIp: null, orgId: 'o', siteId: 's',
    });
    expect(values).toMatchObject({ deviceRole: 'server', deviceRoleSource: 'auto' });
  });
});
