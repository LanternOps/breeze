/**
 * Real-Postgres coverage for the per-org job tenant gate (`orgIsLiveTenant`,
 * services/partnerFanoutOrgs.ts): the metric rollup and security posture
 * fan-outs select an org only while it is live (active/trial, not deleted) under a live partner
 * (active, not deleted). The mocked unit suites prove the predicate is in the
 * WHERE; this proves what it selects.
 */
import './setup';

import { describe, expect, it } from 'vitest';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { isLiveTenantOrg } from '../../services/partnerFanoutOrgs';
import { findRollupOrgRows } from '../../jobs/metricRollups';
import { findSecurityPostureOrgRows } from '../../jobs/securityPostureWorker';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';

async function orgWithDevice(
  partnerOptions: Parameters<typeof createPartner>[0],
  orgOptions: Omit<Parameters<typeof createOrganization>[0], 'partnerId'> = {},
) {
  const partner = await createPartner(partnerOptions);
  const org = await createOrganization({ partnerId: partner.id, ...orgOptions });
  const site = await createSite({ orgId: org.id });
  await createDevice({ orgId: org.id, siteId: site.id });
  return org.id;
}

describe('per-org job tenant gate', () => {
  it('rollups select a live org and skip suspended, deleted and partner-suspended orgs', async () => {
    const live = await orgWithDevice({});
    const trial = await orgWithDevice({}, { status: 'trial' });
    const suspended = await orgWithDevice({}, { status: 'suspended' });
    const deleted = await orgWithDevice({}, { deletedAt: new Date() });
    const partnerSuspended = await orgWithDevice({ status: 'suspended' });
    const partnerDeleted = await orgWithDevice({ deletedAt: new Date() });

    const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => findRollupOrgRows()));
    const selected = new Set(rows.map((row) => row.orgId));

    expect(selected.has(live)).toBe(true);
    expect(selected.has(trial)).toBe(true);
    expect(selected.has(suspended)).toBe(false);
    expect(selected.has(deleted)).toBe(false);
    expect(selected.has(partnerSuspended)).toBe(false);
    expect(selected.has(partnerDeleted)).toBe(false);
  });

  it('the security posture scan selects a live org and skips suspended, deleted and partner-suspended orgs', async () => {
    const live = await orgWithDevice({});
    const trial = await orgWithDevice({}, { status: 'trial' });
    const suspended = await orgWithDevice({}, { status: 'suspended' });
    const deleted = await orgWithDevice({}, { deletedAt: new Date() });
    const partnerSuspended = await orgWithDevice({ status: 'suspended' });
    const partnerDeleted = await orgWithDevice({ deletedAt: new Date() });

    const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => findSecurityPostureOrgRows()));
    const selected = new Set(rows.map((row) => row.orgId));

    expect(selected.has(live)).toBe(true);
    expect(selected.has(trial)).toBe(true);
    expect(selected.has(suspended)).toBe(false);
    expect(selected.has(deleted)).toBe(false);
    expect(selected.has(partnerSuspended)).toBe(false);
    expect(selected.has(partnerDeleted)).toBe(false);
  });

  it('a per-org job\'s run-time check passes a live org and refuses suspended, deleted and partner-suspended orgs', async () => {
    const live = await orgWithDevice({});
    const trial = await orgWithDevice({}, { status: 'trial' });
    const suspended = await orgWithDevice({}, { status: 'suspended' });
    const deleted = await orgWithDevice({}, { deletedAt: new Date() });
    const partnerSuspended = await orgWithDevice({ status: 'suspended' });
    const partnerDeleted = await orgWithDevice({ deletedAt: new Date() });

    const check = (orgId: string) =>
      runOutsideDbContext(() => withSystemDbAccessContext(() => isLiveTenantOrg(db, orgId)));

    expect(await check(live)).toBe(true);
    expect(await check(trial)).toBe(true);
    expect(await check(suspended)).toBe(false);
    expect(await check(deleted)).toBe(false);
    expect(await check(partnerSuspended)).toBe(false);
    expect(await check(partnerDeleted)).toBe(false);
  });
});
