/**
 * The revision of a fleet finding goes up when the finding changes, and only
 * then (#16045). Needs real Postgres: `evidence` is jsonb, which does not keep
 * the order of its keys.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import { deviceReliability, fleetFindings } from '../../db/schema';
import { produceReliabilityOffenders } from '../../services/fleetFindings/producers';
import { reconcileOrgFindings } from '../../services/fleetFindings/reconcile';
import type { CandidateFinding } from '../../services/fleetFindings/types';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

let orgId: string;
let devices: string[];
beforeEach(async () => {
  const partner = await createPartner();
  orgId = (await createOrganization({ partnerId: partner.id })).id;
  const site = await createSite({ orgId });
  devices = [];
  for (let i = 0; i < 6; i += 1) devices.push((await createDevice({ orgId, siteId: site!.id })).id);
});

const candidate = (overrides: Partial<CandidateFinding> = {}): CandidateFinding => ({
  kind: 'log_correlation', semanticKey: 'logcorr:rule', severity: 'warning', title: 'Disk is full', summary: 'On 1 device',
  // Longer keys first: jsonb stores the shorter ones first. The host has no name.
  evidence: { ruleName: 'Disk', samples: [{ hostname: undefined, deviceId: devices[0], count: 3 }], total: 3 },
  members: [{ deviceId: devices[0]!, sourceKind: 'log_correlation', sourceRowId: null, memberEvidence: {} }],
  ...overrides,
});
const pass = (...found: CandidateFinding[]) => withSystemDbAccessContext(() => reconcileOrgFindings(orgId, found));
const finding = async () => (await getTestDb().select().from(fleetFindings).where(eq(fleetFindings.orgId, orgId)))[0]!;

describe('the revision of a fleet finding', () => {
  it('stays when nothing changed, and the finding still counts as seen', async () => {
    await pass(candidate());
    const first = await finding();
    for (let i = 0; i < 3; i += 1) expect(await pass(candidate())).toEqual({ opened: 0, updated: 0, resolved: 0 });
    const last = await finding();
    expect(last.revision).toBe(1);
    expect(last.lastSeenAt.getTime()).toBeGreaterThan(first.lastSeenAt.getTime());
  });

  it.each([
    ['severity', { severity: 'critical' }],
    ['title', { title: 'Disk is nearly full' }],
    ['summary', { summary: 'On 1 server' }],
    ['evidence', { evidence: { ruleName: 'Disk', samples: [], total: 4 } }],
  ] as const)('goes up once when the %s changes, and the change is stored', async (_what, change) => {
    await pass(candidate());
    const changed = candidate(change as Partial<CandidateFinding>);
    expect((await pass(changed)).updated).toBe(1);
    expect((await pass(changed)).updated).toBe(0);
    expect(await finding()).toMatchObject({ revision: 2, ...change });
  });

  it('stays when devices with the same score are read in another order', async () => {
    await getTestDb().insert(deviceReliability).values(devices.map((deviceId) => ({
      deviceId, orgId, reliabilityScore: 20, uptimeScore: 50, crashScore: 50, hangScore: 50, serviceFailureScore: 50,
      hardwareErrorScore: 50, uptime7d: 90, uptime30d: 90, uptime90d: 90, trendDirection: 'stable' as const,
    })));
    const scan = async () => pass(...await withSystemDbAccessContext(() => produceReliabilityOffenders(orgId)));
    expect((await scan()).opened).toBe(1);
    // Written again, so a plain read returns these rows last.
    await getTestDb().execute(sql`UPDATE device_reliability SET uptime_score = 51 WHERE device_id = ${devices[0]}::uuid`);
    await getTestDb().execute(sql`UPDATE device_reliability SET uptime_score = 51 WHERE device_id = ${devices[2]}::uuid`);
    expect((await scan()).updated).toBe(0);
    expect((await finding()).revision).toBe(1);
  });
});
