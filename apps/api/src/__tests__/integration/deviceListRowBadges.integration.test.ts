/**
 * The row badge fields of `POST /devices/query` (#13863) against real Postgres
 * as `breeze_app`: the fields the old Devices list drew its badges from,
 * selected inside the list's own statement (the device's row and the
 * reliability row the statement already joins).
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getTestDb } from './setup';
import { deviceReliability } from '../../db/schema';
import { createOrganization, createPartner, createSite } from './db-utils';
import { insertDevices, insertManualAssets, listQuery, partnerCaller } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Row = Record<string, unknown> & { id: string; class: string };

async function rowsById(res: Response): Promise<Map<string, Row>> {
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  const body = await res.json() as { data: Row[] };
  return new Map(body.data.map((row) => [row.id, row]));
}

describe('POST /devices/query: row badge fields', () => {
  runDb('carries the badge fields of agent rows and leaves them off asset rows', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const caller = await partnerCaller(partner.id);

    const now = Date.now();
    const reportedAt = new Date(now - 60_000).toISOString();
    const flagged = randomUUID();
    const healthy = randomUUID();
    await insertDevices([
      {
        id: flagged,
        orgId: org.id,
        siteId: site!.id,
        updateOfferWithheldReason: 'os_below_minimum',
        updateAttemptTargetVersion: '0.120.0',
        updateAttemptStartedAt: new Date(now - 3 * 3_600_000),
        updateAttemptLastAt: new Date(now - 300_000),
        helperInstallIssue: 'awaiting_server_offer',
        controlPlaneBlockKind: 'untrusted_certificate',
        controlPlaneBlock: {
          kind: 'untrusted_certificate', host: 'example.com', firstSeenAt: reportedAt, lastSeenAt: reportedAt,
          reachableViaEch: false, reportedAt,
        },
        mainAgentSilentSince: new Date(now - 17 * 60_000),
        watchdogStatus: 'connected',
        // The duplicate link names the other device (no FK).
        possibleReplacementOfDeviceId: healthy,
      },
      { id: healthy, orgId: org.id, siteId: site!.id },
    ]);
    await getTestDb().insert(deviceReliability).values({
      deviceId: flagged, orgId: org.id, reliabilityScore: 95, uptimeScore: 50, crashScore: 50, hangScore: 50,
      serviceFailureScore: 50, hardwareErrorScore: 50, uptime7d: 90, uptime30d: 90, uptime90d: 90,
      trendDirection: 'degrading', details: { baseline: { provisional: true } },
    });
    const [manualId] = await insertManualAssets([{ orgId: org.id, siteId: site!.id }]);

    const rows = await rowsById(await caller.post(listQuery({ class: 'all', scope: { orgIds: [org.id] } })));

    expect(rows.get(flagged)).toMatchObject({
      updateOfferWithheldReason: 'os_below_minimum',
      updateAttemptTargetVersion: '0.120.0',
      helperInstallIssue: 'awaiting_server_offer',
      controlPlaneBlockKind: 'untrusted_certificate',
      controlPlaneBlockLastKnownAt: null,
      possibleReplacementOfDeviceId: healthy,
      watchdogStatus: 'connected',
      reliabilityScore: 95,
      reliabilityTrend: 'degrading',
      reliabilityProvisional: true,
    });
    const flaggedRow = rows.get(flagged)!;
    expect(Date.parse(String(flaggedRow.updateAttemptStartedAt))).toBe(now - 3 * 3_600_000);
    expect(Date.parse(String(flaggedRow.updateAttemptLastAt))).toBe(now - 300_000);
    expect(Date.parse(String(flaggedRow.mainAgentSilentSince))).toBe(now - 17 * 60_000);

    expect(rows.get(healthy)).toMatchObject({
      updateOfferWithheldReason: null,
      updateAttemptTargetVersion: null,
      helperInstallIssue: null,
      controlPlaneBlockKind: null,
      possibleReplacementOfDeviceId: null,
      mainAgentSilentSince: null,
      reliabilityTrend: null,
      reliabilityProvisional: false,
    });

    // The one-class statement (`run.ts`) selects the same columns as the union.
    const agentOnly = await rowsById(await caller.post(listQuery({ class: 'agent', scope: { orgIds: [org.id] } })));
    expect(agentOnly.get(flagged)).toMatchObject({ helperInstallIssue: 'awaiting_server_offer', reliabilityProvisional: true });

    const manual = rows.get(manualId!)!;
    expect(manual.class).toBe('manual');
    expect(manual).not.toHaveProperty('updateOfferWithheldReason');
    expect(manual).not.toHaveProperty('reliabilityProvisional');
  });
});
