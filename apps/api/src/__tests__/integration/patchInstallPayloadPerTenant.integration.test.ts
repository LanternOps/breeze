/**
 * The install payload's per-device fields stay with the reporting device (#14129).
 *
 * `buildInstallPatchesPayload` adds `expectedVersion` to a winget ref. Like the package id
 * (patchReportedIdentityPerTenant.integration.test.ts), that version must be the one THIS device
 * reported (`device_patches.available_version`), never the shared `patches.version`, which another
 * tenant's device or an older report may have written. A device that reported none is sent none.
 *
 * Prerequisites:
 *   pnpm test-stack up
 * Run:
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/patchInstallPayloadPerTenant.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { getTestDb } from './setup';
import { deviceCommands, patchApprovals, patches } from '../../db/schema';
import { buildUserApp, patchIdFor, postWithMfa, reportPending, seedDevice, tenant, type Tenant } from './patchPerTenantFixtures';

function unique(prefix: string): string {
  return `${prefix}${Date.now()}${randomUUID().slice(0, 6)}`;
}

type SentRef = { id: string; packageId?: string | null; expectedVersion?: string; restoreOnMissing?: boolean };

async function installPayloadFor(app: Hono, t: Tenant, deviceId: string, patchId: string) {
  await getTestDb()
    .insert(patchApprovals)
    .values({ partnerId: t.partnerId, patchId, status: 'approved', approvedAt: new Date() })
    .onConflictDoNothing();
  const res = await postWithMfa(app, t, `/devices/${deviceId}/patches/install`, { patchIds: [patchId] });
  expect(res.status).toBe(200);
  const [command] = await getTestDb()
    .select({ payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));
  const payload = command?.payload as { patches?: SentRef[]; outcomeVerification?: number } | undefined;
  return { payload, ref: payload?.patches?.find((p) => p.id === patchId) };
}

describe('install payload expectedVersion is the reporting device\'s own (#14129)', () => {
  it('sends this device\'s reported version, never another tenant\'s', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const externalId = unique('winget:Contoso.Versioned');
    const entry = (version: string) => ({ name: 'Contoso Versioned', externalId, source: 'third_party', packageId: externalId, version });

    expect((await reportPending(a.orgId, a.device.agentId, [entry('9.9.9')], 'third_party')).status).toBe(200);
    expect((await reportPending(b.orgId, b.device.agentId, [entry('2.0.0')], 'third_party')).status).toBe(200);
    const patchId = await patchIdFor(externalId);

    const { payload, ref } = await installPayloadFor(app, b, b.device.id, patchId);
    expect(ref).toMatchObject({ packageId: externalId, expectedVersion: '2.0.0', restoreOnMissing: true });
    // The shipped minimum agent version is a placeholder no agent reaches.
    expect(payload).not.toHaveProperty('outcomeVerification');
  });

  it('never falls back to a version left on the shared row', async () => {
    const app = buildUserApp();
    const a = await tenant(app);
    const b = await tenant(app);
    const externalId = unique('winget:Contoso.Unversioned');
    const entry = { name: 'Contoso Unversioned', externalId, source: 'third_party' };

    expect((await reportPending(a.orgId, a.device.agentId, [{ ...entry, version: '9.9.9' }], 'third_party')).status).toBe(200);
    // A report from before versions were kept per device left a version on the shared row.
    await getTestDb().update(patches).set({ version: '9.9.9' }).where(eq(patches.externalId, externalId));
    // B's device reports the update with no version (and no package id).
    expect((await reportPending(b.orgId, b.device.agentId, [entry], 'third_party')).status).toBe(200);
    const patchId = await patchIdFor(externalId);

    const { ref } = await installPayloadFor(app, b, b.device.id, patchId);
    expect(ref).toBeDefined();
    expect(ref).not.toHaveProperty('expectedVersion');
    expect(ref?.packageId ?? null).toBeNull();
    expect(ref?.restoreOnMissing).toBe(true);

    // A second device of A's that reported no version is not sent A's other device's version either.
    const silent = await seedDevice(a.orgId, a.client.env.site.id);
    expect((await reportPending(a.orgId, silent.agentId, [entry], 'third_party')).status).toBe(200);
    expect((await installPayloadFor(app, a, silent.id, patchId)).ref).not.toHaveProperty('expectedVersion');
  });
});
