/**
 * AI-run helpdesk loop W03 (#4176, sub-issue #12386): resolveTicketWorkAdmission
 * on real Postgres. The loader reads under system scope with an explicit org
 * predicate on every table and decides with the pure decideTicketWorkAdmission.
 *
 * The row-backed run_active / ticket_run_ceiling cases and the launcher
 * end-to-end cases (W04, #12387) sit at the bottom: `ai_agent_runs_profile_chk`
 * admits 'ticket_work' since W04's migration. The count query's terms are also
 * pinned in ticketWorkAdmission.test.ts.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns, aiAgents, assetCheckouts, contacts, portalUsers, tickets } from '../../db/schema';
import { buildDbAccessContext } from '../../middleware/auth';
import {
  loadRequesterCheckoutDeviceIds,
  resolveTicketWorkAdmission,
} from '../../services/aiAgents/ticketWorkAdmission';
import { confirmTicketDevice } from '../../services/ticketDeviceConfirm';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { createAndEnqueueAgentRun, registerAgentRunEnqueuer } from '../../services/aiAgents/runService';
import { launchTicketWorkRun } from '../../services/aiAgents/ticketWorkLauncher';
import { usePlatformAiKeyPlaceholder } from './helpers/platformAiKey';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

// Launching goes through createAndEnqueueAgentRun, which resolves the agent's
// model (platform key) and enqueues; a no-op enqueuer keeps admitted runs
// `queued` instead of marking them enqueue_failed.
usePlatformAiKeyPlaceholder();
beforeEach(() => {
  registerAgentRunEnqueuer(async (runId) => ({ enqueued: true, jobId: `agent-run-${runId}` }));
});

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

  runDb('an agent scoped to a reviewed group admits a device a person admitted to it, not a proposed member (#13950)', async () => {
    const s = await scenario();
    __setReviewedGroupsExecuteForTest(true);
    try {
      const db0 = getTestDb();
      const group = async (type: 'static' | 'dynamic', filter: unknown, fields: string[]) => (await db0.execute<{ id: string }>(sql`
        INSERT INTO device_groups (org_id, name, type, filter_conditions, filter_fields_used)
        VALUES (${s.org.id}::uuid, ${`twa-${randomUUID().slice(0, 8)}`}, ${type},
                ${filter === null ? null : JSON.stringify(filter)}::jsonb, ${`{${fields.join(',')}}`}::text[])
        RETURNING id
      `))[0]!.id;
      // A hostname rule: a field the device reports about itself, so a person reviews who is in it.
      const reviewed = await group('dynamic', { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'host' }] }, ['hostname']);
      const ordinary = await group('static', null, []);
      for (const groupId of [reviewed, ordinary]) {
        await db0.execute(sql`INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
          VALUES (${s.d1}::uuid, ${groupId}::uuid, ${s.org.id}::uuid, ${groupId === reviewed ? 'dynamic_rule' : 'manual'})`);
      }
      const scopeTo = (groupId: string) => withSystemDbAccessContext(() => db.update(aiAgents)
        .set({ triggers: { ticketWorkRuns: true, deviceGroupIds: [groupId] } } as never)
        .where(eq(aiAgents.orgId, s.org.id)));
      const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });

      await scopeTo(reviewed);
      expect(await admit(s, t.id)).toEqual({ admit: false, reason: 'device_out_of_scope' });
      await db0.execute(sql`INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
        VALUES (${reviewed}::uuid, ${s.d1}::uuid, ${s.org.id}::uuid, 'admitted', 1)`);
      expect(await admit(s, t.id)).toEqual({ admit: true, ground: 'technician_attestation', deviceId: s.d1 });

      await scopeTo(ordinary);
      expect(await admit(s, t.id)).toEqual({ admit: true, ground: 'technician_attestation', deviceId: s.d1 });
    } finally {
      __setReviewedGroupsExecuteForTest(null);
    }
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

// ── W04 (#12387): row-backed counts and the launcher, end to end ────────────

const techLaunch = (s: Scenario, ticketId: string) =>
  launchTicketWorkRun({ orgId: s.org.id, ticketId, trigger: { kind: 'technician', userId: s.tech } });

async function ticketWorkRun(s: Scenario, ticketId: string, status: string, agentId?: string) {
  const [row] = await withSystemDbAccessContext(() => db.insert(aiAgentRuns).values({
    agentId: agentId ?? s.baselineId!, orgId: s.org.id, triggerKind: 'ticket', dedupeKey: `twa-w04-${randomUUID()}`,
    modeAtStart: 'shadow', policySnapshot: {}, profile: 'ticket_work', ticketId, deviceId: s.d1, status,
  } as never).returning({ id: aiAgentRuns.id }));
  return row!.id;
}

const setRunStatus = (runId: string, status: string) =>
  getTestDb().execute(sql`UPDATE ai_agent_runs SET status = ${status} WHERE id = ${runId}`);

const ticketWorkRunsOf = (ticketId: string) => getTestDb().select().from(aiAgentRuns)
  .where(sql`${aiAgentRuns.ticketId} = ${ticketId} AND ${aiAgentRuns.profile} = 'ticket_work'`);

describe('ticket_work admission over real run rows', () => {
  runDb('a queued ticket_work row → run_active; a re-check of that very run is not refused for it', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    const runId = await ticketWorkRun(s, t.id, 'queued');
    expect(await admit(s, t.id)).toEqual({ admit: false, reason: 'run_active' });
    expect(await admit(s, t.id, { runId })).toMatchObject({ admit: true });
  });

  runDb('an awaiting_approval ticket_work row is not active', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    await ticketWorkRun(s, t.id, 'awaiting_approval');
    expect(await admit(s, t.id)).toMatchObject({ admit: true });
  });

  runDb('three ticket_work rows of any status (none active) → ticket_run_ceiling', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    for (const status of ['completed', 'failed', 'awaiting_approval']) await ticketWorkRun(s, t.id, status);
    expect(await admit(s, t.id)).toEqual({ admit: false, reason: 'ticket_run_ceiling' });
  });

  runDb('ai_agent_runs_profile_chk admits ticket_work as the app role (org context)', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    const ctx = buildDbAccessContext({ scope: 'organization', orgId: s.org.id, accessibleOrgIds: [s.org.id], partnerId: null, userId: s.tech });
    const [row] = await withDbAccessContext(ctx, () => db.insert(aiAgentRuns).values({
      agentId: s.baselineId!, orgId: s.org.id, triggerKind: 'ticket', dedupeKey: `twa-app-${randomUUID()}`,
      modeAtStart: 'shadow', policySnapshot: {}, profile: 'ticket_work', ticketId: t.id, deviceId: s.d1,
    } as never).returning({ id: aiAgentRuns.id, profile: aiAgentRuns.profile }));
    expect(row?.profile).toBe('ticket_work');
  });
});

describe('launchTicketWorkRun end to end', () => {
  runDb('an AI-chosen device admits no run; after a technician confirms it, a technician launch succeeds', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, deviceLinkSource: 'ai' });
    expect(await launchTicketWorkRun({
      orgId: s.org.id, ticketId: t.id, trigger: { kind: 'triage', triageRunId: randomUUID(), goal: 'Check the spooler service' },
    })).toEqual({ launched: false, reason: 'device_link_untrusted' });
    expect(await ticketWorkRunsOf(t.id)).toHaveLength(0);

    const ctx = buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: [s.org.id], partnerId: s.partner.id, userId: s.tech });
    await withDbAccessContext(ctx, () => confirmTicketDevice(t.id, { deviceId: s.d1 }, { kind: 'user', userId: s.tech }));
    const result = await techLaunch(s, t.id);
    expect(result).toMatchObject({ launched: true });
    const runs = await ticketWorkRunsOf(t.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ profile: 'ticket_work', ticketId: t.id, deviceId: s.d1 });
  });

  runDb('an act agent with ticketAutonomousWrites still starts the run in shadow', async () => {
    const s = await scenario({ orgMode: 'act', orgRow: { ticketWorkRuns: true, ticketAutonomousWrites: true } });
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    const result = await techLaunch(s, t.id);
    expect(result).toMatchObject({ launched: true });
    const [run] = await ticketWorkRunsOf(t.id);
    expect(run).toMatchObject({ modeAtStart: 'shadow', profile: 'ticket_work', deviceId: s.d1, ticketId: t.id });
  });

  runDb('two parallel technician launches admit exactly one run', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    const results = await Promise.all([techLaunch(s, t.id), techLaunch(s, t.id)]);
    const launched = results.filter((r) => r.launched);
    const refused = results.filter((r) => !r.launched);
    expect(launched).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(['run_active', 'ticket_work_run_active']).toContain((refused[0] as { reason: string }).reason);
    expect(await ticketWorkRunsOf(t.id)).toHaveLength(1);
  });

  // Straight to run admission, past W03's advisory pre-check, so only the
  // in-lock rule 4b3 can keep the parallel inserts to one.
  const admitDirect = (s: Scenario, ticketId: string) => createAndEnqueueAgentRun({
    orgId: s.org.id, kind: 'helpdesk', triggerKind: 'ticket', ticketId, deviceId: s.d1, profile: 'ticket_work',
    triggerRef: { ticketId }, dedupeKey: `ticket-work:tech:${randomUUID()}`,
  });

  runDb('five parallel admissions past the pre-check insert exactly one run (rule 4b3)', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    const results = await Promise.all(Array.from({ length: 5 }, () => admitDirect(s, t.id)));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    for (const r of results.filter((x) => !x.created)) expect(r).toEqual({ created: false, skipped: 'ticket_work_run_active' });
    expect(await ticketWorkRunsOf(t.id)).toHaveLength(1);
  });

  runDb('with two settled runs, parallel admissions past the pre-check add exactly one more (the ceiling binds)', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    await ticketWorkRun(s, t.id, 'completed');
    await ticketWorkRun(s, t.id, 'failed');
    const results = await Promise.all(Array.from({ length: 4 }, () => admitDirect(s, t.id)));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    // The losers see either the new active run or the full ceiling, by timing.
    for (const r of results.filter((x) => !x.created)) {
      expect(['ticket_work_run_active', 'ticket_work_ceiling']).toContain((r as { skipped: string }).skipped);
    }
    expect(await ticketWorkRunsOf(t.id)).toHaveLength(3);
  });

  runDb('a ticket relinked to another device refuses the admission in the lock', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    await getTestDb().execute(sql`UPDATE tickets SET device_id = ${s.d2} WHERE id = ${t.id}`);
    expect(await admitDirect(s, t.id)).toEqual({ created: false, skipped: 'ticket_work_device_changed' });
  });

  runDb('the fourth run on a ticket is refused even after the first three settle', async () => {
    const s = await scenario();
    const t = await ticket(s, { deviceId: s.d1, ...technicianStamp(s) });
    for (let n = 0; n < 3; n += 1) {
      const r = await techLaunch(s, t.id);
      expect(r).toMatchObject({ launched: true });
      await setRunStatus((r as { runId: string }).runId, 'completed');
    }
    const fourth = await techLaunch(s, t.id);
    expect(fourth).toEqual({ launched: false, reason: 'ticket_run_ceiling' });
    expect(await ticketWorkRunsOf(t.id)).toHaveLength(3);
  });
});
