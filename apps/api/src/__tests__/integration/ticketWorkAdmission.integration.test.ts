/**
 * AI-run helpdesk loop W03 (#4176, sub-issue #12386): resolveTicketWorkAdmission
 * on real Postgres. The loader reads under system scope with an explicit org
 * predicate on every table and decides with the pure decideTicketWorkAdmission.
 *
 * `ai_agent_runs_profile_chk` refuses 'ticket_work' until W04 widens it, so the
 * row-backed run_active / ticket_run_ceiling cases arrive with W04; the count
 * query's terms are pinned in ticketWorkAdmission.test.ts.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns, aiAgents, assetCheckouts, contacts, portalUsers, tickets } from '../../db/schema';
import { buildDbAccessContext } from '../../middleware/auth';
import {
  loadRequesterCheckoutDeviceIds,
  resolveTicketWorkAdmission,
} from '../../services/aiAgents/ticketWorkAdmission';
import { confirmTicketDevice } from '../../services/ticketDeviceConfirm';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

beforeAll(() => {
  // Without it resolveEffectiveAgentInner forces enabled: false and every case
  // would refuse with agent_off.
  process.env.BREEZE_AI_AGENTS_ENABLED = 'true';
});

type Triggers = Record<string, unknown>;
function policyFields(mode: 'off' | 'shadow' | 'act', triggers: Triggers) {
  return {
    enabled: true,
    mode,
    model: null,
    toolAllowlist: ['manage_tickets'],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: {},
    triggers,
    recipients: { userIds: [], roleIds: [] },
    instructions: null,
    cooldownSeconds: 0,
  };
}

async function scenario(opts: {
  baseline?: Triggers | null;
  orgRow?: Triggers | null;
  orgMode?: 'off' | 'shadow' | 'act';
} = {}) {
  const partner = (await createPartner())!;
  const org = (await createOrganization({ partnerId: partner.id }))!;
  const site = (await createSite({ orgId: org.id }))!;
  const otherSite = (await createSite({ orgId: org.id }))!;
  const d1 = (await createDevice({ orgId: org.id, siteId: site.id })).id;
  const d2 = (await createDevice({ orgId: org.id, siteId: site.id })).id;
  const tech = (await createUser({ partnerId: partner.id, email: `twa-tech-${randomUUID()}@example.com`, status: 'active' }))!;
  let baselineId: string | null = null;
  await withSystemDbAccessContext(async () => {
    if (opts.baseline !== null) {
      const [b] = await db.insert(aiAgents).values({
        partnerId: partner.id, orgId: null, kind: 'helpdesk', name: 'Helpdesk baseline',
        ...policyFields('shadow', opts.baseline ?? {}), createdBy: tech.id,
      } as never).returning({ id: aiAgents.id });
      baselineId = b!.id;
    }
    if (opts.orgRow !== null) {
      await db.insert(aiAgents).values({
        partnerId: null, orgId: org.id, kind: 'helpdesk', name: 'Helpdesk org',
        ...policyFields(opts.orgMode ?? 'shadow', opts.orgRow ?? { ticketWorkRuns: true }), createdBy: tech.id,
      } as never);
    }
  });
  return { partner, org, site, otherSite, d1, d2, tech: tech.id, baselineId };
}
type Scenario = Awaited<ReturnType<typeof scenario>>;

async function ticket(s: Scenario, values: Partial<typeof tickets.$inferInsert> = {}) {
  const [row] = await withSystemDbAccessContext(() =>
    db.insert(tickets).values({
      orgId: s.org.id, partnerId: s.partner.id, ticketNumber: `TWA-${randomUUID().slice(0, 12)}`,
      subject: 'Work', source: 'manual', status: 'open', ...values,
    } as typeof tickets.$inferInsert).returning());
  return row!;
}

const admit = (s: Scenario, ticketId: string, extra: { attestedBy?: string; runId?: string } = {}) =>
  resolveTicketWorkAdmission({ orgId: s.org.id, ticketId, ...extra });

const technicianStamp = (s: Scenario) => ({
  deviceLinkSource: 'technician' as const, deviceLinkConfirmedBy: s.tech, deviceLinkConfirmedAt: new Date(),
});

describe('resolveTicketWorkAdmission', () => {
  runDb('a technician-set device admits with technician_attestation', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    expect(await admit(s, t.id)).toEqual({ admit: true, ground: 'technician_attestation', deviceId: s.d1 });
  });

  runDb('an AI-linked device is device_link_untrusted; after confirmTicketDevice it admits (spec §8 contract 1)', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, deviceLinkSource: 'ai' });
    expect(await admit(s, t.id)).toEqual({ admit: false, reason: 'device_link_untrusted' });
    const ctx = buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: [s.org.id], partnerId: s.partner.id, userId: s.tech });
    await withDbAccessContext(ctx, () => confirmTicketDevice(t.id, { deviceId: s.d1 }, { kind: 'user', userId: s.tech }));
    expect(await admit(s, t.id)).toEqual({ admit: true, ground: 'technician_attestation', deviceId: s.d1 });
  });

  runDb('an AI-linked device attested now by an active staff user admits', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, deviceLinkSource: 'ai' });
    expect(await admit(s, t.id, { attestedBy: s.tech })).toEqual({ admit: true, ground: 'technician_attestation', deviceId: s.d1 });
  });

  runDb('attestedBy of a suspended user or another partner does not attest', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, deviceLinkSource: 'ai' });
    const disabled = (await createUser({ partnerId: s.partner.id, email: `twa-off-${randomUUID()}@example.com`, status: 'disabled' }))!;
    const otherPartner = (await createPartner())!;
    const stranger = (await createUser({ partnerId: otherPartner.id, email: `twa-x-${randomUUID()}@example.com`, status: 'active' }))!;
    const otherOrg = (await createOrganization({ partnerId: s.partner.id }))!;
    const otherOrgUser = (await createUser({ partnerId: s.partner.id, orgId: otherOrg.id, email: `twa-o-${randomUUID()}@example.com`, status: 'active' }))!;
    for (const u of [disabled.id, stranger.id, otherOrgUser.id, randomUUID()]) {
      expect(await admit(s, t.id, { attestedBy: u })).toEqual({ admit: false, reason: 'device_link_untrusted' });
    }
  });

  runDb('an alert ticket admits with ground alert', async () => {
    const s = await scenario();
    const t = await ticket(s, { source: 'alert', deviceId: s.d1, deviceLinkSource: 'alert' });
    expect(await admit(s, t.id)).toEqual({ admit: true, ground: 'alert', deviceId: s.d1 });
  });

  runDb('an email ticket from an unknown sender (requester none, no device) never admits (spec §8 contract 2)', async () => {
    const s = await scenario();
    const t = await ticket(s, { source: 'email', submitterEmail: 'stranger@example.net', requesterVerification: 'none' });
    expect(await admit(s, t.id)).toEqual({ admit: false, reason: 'no_device' });
  });

  runDb('the partner baseline alone cannot turn the stage on', async () => {
    const s = await scenario({ baseline: { ticketWorkRuns: true }, orgRow: {} });
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    expect(await admit(s, t.id)).toEqual({ admit: false, reason: 'stage_disabled' });
    const noOrgRow = await scenario({ baseline: { ticketWorkRuns: true }, orgRow: null });
    const t2 = await ticket(noOrgRow, { deviceId: noOrgRow.d1, ...technicianStamp(noOrgRow) });
    expect(await admit(noOrgRow, t2.id)).toEqual({ admit: false, reason: 'stage_disabled' });
  });

  runDb('agent mode off → agent_off; no helpdesk agent at all → agent_off', async () => {
    const off = await scenario({ orgMode: 'off' });
    const t = await ticket(off, { deviceId: off.d1, ...technicianStamp(off) });
    expect(await admit(off, t.id)).toEqual({ admit: false, reason: 'agent_off' });
    const none = await scenario({ baseline: null, orgRow: null });
    const t2 = await ticket(none, { deviceId: none.d1, ...technicianStamp(none) });
    expect(await admit(none, t2.id)).toEqual({ admit: false, reason: 'agent_off' });
  });

  runDb('a device in another org named by a raw write → device_out_of_scope', async () => {
    const s = await scenario();
    const otherOrg = (await createOrganization({ partnerId: s.partner.id }))!;
    const otherSite = (await createSite({ orgId: otherOrg.id }))!;
    const foreign = (await createDevice({ orgId: otherOrg.id, siteId: otherSite.id })).id;
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    await getTestDb().execute(sql`UPDATE tickets SET device_id = ${foreign}, device_link_source = 'technician',
      device_link_confirmed_by = ${s.tech}, device_link_confirmed_at = now() WHERE id = ${t.id}`);
    expect(await admit(s, t.id)).toEqual({ admit: false, reason: 'device_out_of_scope' });
  });

  runDb('a decommissioned device → device_decommissioned', async () => {
    const s = await scenario();
    await getTestDb().execute(sql`UPDATE devices SET status = 'decommissioned' WHERE id = ${s.d1}`);
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    expect(await admit(s, t.id)).toEqual({ admit: false, reason: 'device_decommissioned' });
  });

  runDb('a site-restricted agent and a device outside it → device_out_of_scope', async () => {
    const s = await scenario();
    await withSystemDbAccessContext(() => db.update(aiAgents)
      .set({ triggers: { ticketWorkRuns: true, siteIds: [s.otherSite.id] } } as never)
      .where(eq(aiAgents.orgId, s.org.id)));
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    expect(await admit(s, t.id)).toEqual({ admit: false, reason: 'device_out_of_scope' });
  });

  runDb('a verified requester with one active checkout and no device: the chain finds it, and ground 3 still refuses (no_device)', async () => {
    const s = await scenario();
    const [c] = await withSystemDbAccessContext(() =>
      db.insert(contacts).values({ orgId: s.org.id, email: `twa-c-${randomUUID()}@example.com`, createdVia: 'staff' }).returning());
    const [pu] = await getTestDb().insert(portalUsers).values({
      orgId: s.org.id, email: `twa-pu-${randomUUID()}@example.com`, authMethod: 'password', browserAccess: 'granted', contactId: c!.id,
    } as never).returning({ id: portalUsers.id });
    await getTestDb().insert(assetCheckouts).values({ orgId: s.org.id, deviceId: s.d1, checkedOutTo: pu!.id });
    const t = await ticket(s, { requesterContactId: c!.id, requesterVerification: 'matched_contact' });
    expect(await withSystemDbAccessContext(() =>
      loadRequesterCheckoutDeviceIds(s.org.id, { requesterContactId: c!.id, submittedBy: null }))).toEqual([s.d1]);
    expect(await admit(s, t.id)).toEqual({ admit: false, reason: 'no_device' });
  });

  runDb('the chain covers every login of the contact and ignores checked-in rows and other orgs', async () => {
    const s = await scenario();
    const otherOrg = (await createOrganization({ partnerId: s.partner.id }))!;
    const otherSite = (await createSite({ orgId: otherOrg.id }))!;
    const foreign = (await createDevice({ orgId: otherOrg.id, siteId: otherSite.id })).id;
    const [c] = await withSystemDbAccessContext(() =>
      db.insert(contacts).values({ orgId: s.org.id, email: `twa-c-${randomUUID()}@example.com`, createdVia: 'staff' }).returning());
    const pus = await getTestDb().insert(portalUsers).values([1, 2].map((n) => ({
      orgId: s.org.id, email: `twa-pu${n}-${randomUUID()}@example.com`, authMethod: 'password', browserAccess: 'granted', contactId: c!.id,
    })) as never).returning({ id: portalUsers.id });
    const [otherLogin] = await getTestDb().insert(portalUsers).values({
      orgId: s.org.id, email: `twa-other-${randomUUID()}@example.com`, authMethod: 'password', browserAccess: 'granted',
    } as never).returning({ id: portalUsers.id });
    await getTestDb().insert(assetCheckouts).values([
      { orgId: s.org.id, deviceId: s.d1, checkedOutTo: pus[0]!.id },
      { orgId: s.org.id, deviceId: s.d2, checkedOutTo: pus[1]!.id },
      { orgId: s.org.id, deviceId: s.d1, checkedOutTo: pus[1]!.id, checkedInAt: new Date() },
      { orgId: otherOrg.id, deviceId: foreign, checkedOutTo: pus[0]!.id },
    ]);
    const viaContact = await withSystemDbAccessContext(() =>
      loadRequesterCheckoutDeviceIds(s.org.id, { requesterContactId: c!.id, submittedBy: null }));
    expect(viaContact).toEqual([s.d1, s.d2].sort());
    const viaLoginOnly = await withSystemDbAccessContext(() =>
      loadRequesterCheckoutDeviceIds(s.org.id, { requesterContactId: null, submittedBy: otherLogin!.id }));
    expect(viaLoginOnly).toEqual([]);
  });

  runDb('runs of other profiles (triage) on the same ticket count toward neither run_active nor the ceiling', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    await withSystemDbAccessContext(() => db.insert(aiAgentRuns).values([1, 2, 3, 4].map((n) => ({
      agentId: s.baselineId!, orgId: s.org.id, triggerKind: 'ticket', dedupeKey: `twa-${t.id}-${n}`,
      modeAtStart: 'shadow', policySnapshot: {}, profile: 'triage', ticketId: t.id, status: n === 1 ? 'running' : 'completed',
    })) as never));
    expect(await admit(s, t.id)).toEqual({ admit: true, ground: 'technician_attestation', deviceId: s.d1 });
  });

  runDb('called from an org-scoped request context it reads under system scope and returns the same answer', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    const ctx = buildDbAccessContext({ scope: 'organization', orgId: s.org.id, accessibleOrgIds: [s.org.id], partnerId: null, userId: s.tech });
    expect(await withDbAccessContext(ctx, () => admit(s, t.id)))
      .toEqual({ admit: true, ground: 'technician_attestation', deviceId: s.d1 });
  });

  runDb('an unknown ticket id or a ticket of another org throws 404', async () => {
    const s = await scenario();
    await expect(admit(s, randomUUID())).rejects.toMatchObject({ status: 404 });
    const other = await scenario();
    const t = await ticket(other, { deviceId: other.d1, ...technicianStamp(other) });
    await expect(admit(s, t.id)).rejects.toMatchObject({ status: 404 });
  });

  runDb('a resolved or closed ticket → ticket_closed', async () => {
    const s = await scenario();
    for (const status of ['resolved', 'closed'] as const) {
      const t = await ticket(s, { status, deviceId: s.d1, ...technicianStamp(s) });
      expect(await admit(s, t.id)).toEqual({ admit: false, reason: 'ticket_closed' });
    }
  });
});
