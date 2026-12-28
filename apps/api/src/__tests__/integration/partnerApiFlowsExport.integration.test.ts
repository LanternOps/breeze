/**
 * W04b (#12444): the read-only flows export on real Postgres.
 *
 * The route reads as breeze_app under forced RLS; the watermark triggers run
 * inside the real flow services' transactions. The route traversal through the
 * real Partner API authentication is in partnerApiRls.integration.test.ts, and
 * the lock cases against an open export reader are in
 * partnerExportChildUpdateLock.integration.test.ts.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db as appDb, withDbAccessContext } from '../../db';
import { automations, flows, flowVersions, users } from '../../db/schema';
import { partnerConfigurationRoutes } from '../../routes/partnerApi/configuration';
import { partnerConfigurationFlowRoutes } from '../../routes/partnerApi/configurationFlows';
import { deleteDraftFlow } from '../../services/flows/deleteDraft';
import { saveDraftFlow } from '../../services/flows/service';
import { disableFlow, enableFlow } from '../../services/flows/versions';
import { assignUserToOrganization, createOrganization, createPartner, createRole, createUser } from './db-utils';
import { interactiveOrgAuth, orgContext } from './helpers/flowRls';
import { seedEnabledFlow } from './helpers/flowSeed';
import { replayMigration } from './replayMigration';
import { getTestDb } from './setup';

vi.mock('../../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config/env')>()),
  PARTNER_API_CURSOR_SIGNING_KEY: Buffer.from('0123456789abcdef0123456789abcdef', 'utf8'),
}));

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MIGRATION_FILE = '2027-02-28-180000-partner-export-flows.sql';

beforeAll(() => { process.env.FLOWS_ENABLED = 'true'; });

const documentOf = (name: string, minutes = 1) => ({
  version: 1, name, trigger: { type: 'manual' }, inputs: [], steps: [{ id: 'a', tool: 'wait', input: { minutes } }],
});

interface FlowRecord {
  id: string;
  orgId: string;
  sourceScope: string;
  sourceUpdatedAt: string;
  draft: { name: string; definition: Record<string, unknown>; definitionVersion: number; status: string };
  live: { sequence: number; enabledAt: string; delegatorId: string | null; definition: Record<string, unknown> } | null;
}
interface Envelope { snapshotAt: string; data: FlowRecord[]; nextCursor: string | null; hasMore: boolean }

/** The export as one key sees it: a partner principal with exactly these organizations. */
function exportFor(partnerId: string, orgIds: string[]) {
  const roles: Array<{ who: string; bypass: boolean }> = [];
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('partnerApiPrincipal', {
      partnerServicePrincipalId: randomUUID(), keyId: randomUUID(), partnerId, name: 'Flows export test',
      scopes: ['configuration:read'], accessibleOrgIds: orgIds, rateLimit: 600,
    });
    await withDbAccessContext({
      scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [partnerId],
      currentPartnerId: partnerId, userId: null,
    }, async () => {
      const [role] = await appDb.execute<{ who: string; bypass: boolean }>(
        sql`SELECT current_user AS who, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user`,
      );
      roles.push(role!);
      await appDb.execute(sql`SELECT public.breeze_partner_export_lock_partners_shared(ARRAY[${partnerId}::uuid])`);
      await next();
    });
  });
  app.route('/', partnerConfigurationRoutes);
  app.route('/', partnerConfigurationFlowRoutes);
  const get = async <T = Envelope>(path: string): Promise<T> => {
    const response = await app.request(path);
    expect(response.status, `${path}: ${await response.clone().text()}`).toBe(200);
    expect(roles.at(-1)).toEqual({ who: 'breeze_app', bypass: false });
    return response.json() as Promise<T>;
  };
  return {
    get,
    full: () => get('/flows'),
    since: (snapshotAt: string) => get(`/flows?updatedSince=${encodeURIComponent(snapshotAt)}`),
  };
}

async function insertFlow(owner: { orgId: string } | { partnerId: string }, name: string): Promise<string> {
  const [row] = await getTestDb().insert(flows).values({
    orgId: 'orgId' in owner ? owner.orgId : null,
    partnerId: 'partnerId' in owner ? owner.partnerId : null,
    slug: `x_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    name, definition: documentOf(name), effectiveTier: 1,
  }).returning({ id: flows.id });
  return row!.id;
}

async function orgFixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const role = await createRole({ scope: 'organization', orgId: org.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `flows-export-${randomUUID()}@example.com` });
  await assignUserToOrganization(user.id, org.id, role.id);
  const auth = interactiveOrgAuth(org.id, partner.id, user);
  const as = <T>(fn: () => Promise<T>) => withDbAccessContext(orgContext(org.id, partner.id, user.id), fn);
  return { partner, org, user, auth, as };
}

async function flowsClock(orgId: string): Promise<string | null> {
  const [row] = await getTestDb().execute<{ at: string }>(sql`
    SELECT updated_at::text AS at FROM public.partner_export_configuration_org_state
    WHERE org_id = ${orgId}::uuid AND resource = 'flows'
  `);
  return row?.at ?? null;
}

/** Runs `write` in its own transaction and returns the export locks that transaction recorded. */
async function exportLocksTakenBy(write: (tx: Parameters<Parameters<ReturnType<typeof getTestDb>['transaction']>[0]>[0]) => Promise<unknown>) {
  return getTestDb().transaction(async (tx) => {
    await write(tx);
    const [row] = await tx.execute<{ orgs: string; partners: string }>(sql`
      SELECT COALESCE(current_setting('breeze.partner_export_org_locks', true), '') AS orgs,
             COALESCE(current_setting('breeze.partner_export_partner_locks', true), '') AS partners
    `);
    return `${row!.orgs}${row!.partners}`;
  });
}

describe('partner flows export (real Postgres, #12444)', () => {
  runDb("the flows export is read-only and scoped to the partner's orgs", async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const sibling = await createOrganization({ partnerId: partner.id });
    const foreignPartner = await createPartner();
    const foreignOrg = await createOrganization({ partnerId: foreignPartner.id });
    const mine = await insertFlow({ orgId: org.id }, 'Mine');
    const siblings = await insertFlow({ orgId: sibling.id }, 'Sibling org');
    const wide = await insertFlow({ partnerId: partner.id }, 'Partner-wide');
    const foreign = await insertFlow({ orgId: foreignOrg.id }, 'Foreign org');
    const foreignWide = await insertFlow({ partnerId: foreignPartner.id }, 'Foreign partner-wide');

    // A key limited to one organization: that org's flow and the partner-wide one, for that org only.
    const limited = await exportFor(partner.id, [org.id]).full();
    expect(limited.data.map((r) => [r.id, r.orgId]).sort()).toEqual([[mine, org.id], [wide, org.id]].sort());
    // A key with both organizations.
    const both = await exportFor(partner.id, [org.id, sibling.id]).full();
    expect(both.data.map((r) => `${r.id}:${r.orgId}`).sort()).toEqual(
      [`${mine}:${org.id}`, `${siblings}:${sibling.id}`, `${wide}:${org.id}`, `${wide}:${sibling.id}`].sort(),
    );
    // The other partner sees exactly its own.
    const theirs = await exportFor(foreignPartner.id, [foreignOrg.id]).full();
    expect(theirs.data.map((r) => r.id).sort()).toEqual([foreign, foreignWide].sort());
    // Even a principal carrying another partner's organization id gets no row of it.
    const crossed = await exportFor(partner.id, [org.id, foreignOrg.id]).full();
    expect(crossed.data.map((r) => [r.id, r.orgId]).sort()).toEqual([[mine, org.id], [wide, org.id]].sort());
  });

  runDb('a partner-wide flow appears exactly as a partner-wide automation does', async () => {
    const partner = await createPartner();
    const orgs = [await createOrganization({ partnerId: partner.id }), await createOrganization({ partnerId: partner.id })];
    const flowId = await insertFlow({ partnerId: partner.id }, 'Partner-wide');
    const [job] = await getTestDb().insert(automations).values({
      partnerId: partner.id, name: 'Partner-wide', trigger: { type: 'manual' }, actions: [],
    }).returning({ id: automations.id });

    const api = exportFor(partner.id, orgs.map((o) => o.id));
    const shape = (e: Envelope, id: string) =>
      e.data.filter((r) => r.id === id).map((r) => ({ orgId: r.orgId, sourceScope: r.sourceScope })).sort((a, b) => a.orgId.localeCompare(b.orgId));
    const automation = shape(await api.get('/automations'), job!.id);
    expect(automation).toHaveLength(2);
    expect(shape(await api.full(), flowId)).toEqual(automation);
    expect(automation.every((r) => r.sourceScope === 'partner')).toBe(true);

    // A key limited to one organization, and an incremental read after a change to each.
    const limited = exportFor(partner.id, [orgs[0]!.id]);
    const { snapshotAt } = await limited.full();
    await getTestDb().update(flows).set({ name: 'Renamed' }).where(eq(flows.id, flowId));
    await getTestDb().update(automations).set({ name: 'Renamed' }).where(eq(automations.id, job!.id));
    const since = `?updatedSince=${encodeURIComponent(snapshotAt)}`;
    const oneOrg = [{ orgId: orgs[0]!.id, sourceScope: 'partner' }];
    expect(shape(await limited.get(`/automations${since}`), job!.id)).toEqual(oneOrg);
    expect(shape(await limited.get(`/flows${since}`), flowId)).toEqual(oneOrg);
  });

  runDb('a draft edit, an enable, a disable and a delete each show up in an incremental read', async () => {
    const f = await orgFixture();
    const api = exportFor(f.partner.id, [f.org.id]);
    const kept = await insertFlow({ orgId: f.org.id }, 'Kept');
    const flowId = await insertFlow({ orgId: f.org.id }, 'Edited');
    const only = (e: Envelope, id: string) => e.data.find((r) => r.id === id);

    let last = await api.full();
    expect(only(last, flowId)).toMatchObject({ sourceScope: 'organization', live: null, draft: { status: 'draft', definitionVersion: 1 } });
    expect((await api.since(last.snapshotAt)).data).toEqual([]);

    // Edit the draft.
    const saved = await f.as(() => saveDraftFlow(f.auth, { flowId, document: documentOf('Edited once', 5), expectedVersion: 1 }));
    expect(saved).toMatchObject({ saved: true });
    let next = await api.since(last.snapshotAt);
    expect(only(next, flowId)).toMatchObject({ live: null, draft: { name: 'Edited once', definitionVersion: 2, status: 'draft' } });
    last = next;

    // Enable it: the publication appears.
    expect(await f.as(() => enableFlow(f.auth, flowId, { expectedVersion: 2, preApprovedStepIds: [] }))).toMatchObject({ ok: true });
    next = await api.since(last.snapshotAt);
    const enabled = only(next, flowId)!;
    expect(enabled).toMatchObject({ draft: { status: 'enabled' }, live: { sequence: 1, delegatorId: f.user.id } });
    expect(enabled.live!.definition).toEqual(enabled.draft.definition);
    const [stored] = await getTestDb().select({ at: flows.enabledAt }).from(flows).where(eq(flows.id, flowId));
    expect(enabled.live!.enabledAt).toBe(stored!.at!.toISOString());
    last = next;

    // Disable it: the publication is gone.
    expect(await f.as(() => disableFlow(f.auth, flowId))).toMatchObject({ ok: true });
    next = await api.since(last.snapshotAt);
    expect(only(next, flowId)).toMatchObject({ draft: { status: 'disabled' }, live: null });
    last = next;

    // Delete another draft: the organization's set is listed again without it.
    const doomed = await insertFlow({ orgId: f.org.id }, 'Doomed');
    next = await api.since(last.snapshotAt);
    expect(only(next, doomed)).toBeDefined();
    last = next;
    expect(await f.as(() => deleteDraftFlow(f.auth, doomed, 1))).toEqual({ ok: true });
    next = await api.since(last.snapshotAt);
    expect(next.data.map((r) => r.id).sort()).toEqual([kept, flowId].sort());
  });

  runDb('a paused flow keeps its publication, and an edited draft differs from it', async () => {
    const f = await orgFixture();
    const { flowId } = await seedEnabledFlow({
      partnerId: f.partner.id, orgId: f.org.id, delegatorUserId: f.user.id, definition: documentOf('Published'), pins: [],
    });
    await getTestDb().update(flows).set({ status: 'paused', pausedReason: 'drift' }).where(eq(flows.id, flowId));
    await getTestDb().update(flows).set({ definition: documentOf('Draft', 9), definitionVersion: 2 }).where(eq(flows.id, flowId));
    const [record] = (await exportFor(f.partner.id, [f.org.id]).full()).data;
    expect(record).toMatchObject({
      draft: { status: 'paused', definitionVersion: 2, definition: documentOf('Draft', 9) },
      live: { sequence: 1, definition: documentOf('Published') },
    });
  });

  runDb('the webhook secret is never in the export', async () => {
    const f = await orgFixture();
    const flowId = await insertFlow({ orgId: f.org.id }, 'Hooked');
    await getTestDb().update(flows).set(RUN_TIME_WRITES.webhookSecret!).where(eq(flows.id, flowId));
    await getTestDb().update(flows).set(RUN_TIME_WRITES.authFailure!).where(eq(flows.id, flowId));
    await getTestDb().update(flows).set(RUN_TIME_WRITES.admissionRefusal!).where(eq(flows.id, flowId));
    const body = await exportFor(f.partner.id, [f.org.id]).full();
    expect(body.data.map((r) => r.id)).toEqual([flowId]);
    expect(Object.keys(body.data[0]!).sort()).toEqual(['draft', 'id', 'live', 'orgId', 'revision', 'siteId', 'sourceScope', 'sourceUpdatedAt']);
    expect(Object.keys(body.data[0]!.draft).sort()).toEqual(['definition', 'definitionVersion', 'description', 'name', 'status']);
    expect(JSON.stringify(body)).not.toMatch(/sentinel-cipher|sentinel-print|bad_signature|monthly_cap/);
  });

  runDb('a run-time column write moves no clock, takes no export lock and is not in an incremental read', async () => {
    const f = await orgFixture();
    const { flowId, publicationId } = await seedEnabledFlow({
      partnerId: f.partner.id, orgId: f.org.id, delegatorUserId: f.user.id, definition: documentOf('Live'), pins: [],
    });
    const api = exportFor(f.partner.id, [f.org.id]);
    const { snapshotAt } = await api.full();
    const before = await flowsClock(f.org.id);
    expect(before).not.toBeNull();
    for (const [name, set] of Object.entries(RUN_TIME_WRITES)) {
      expect(await exportLocksTakenBy((tx) => tx.update(flows).set(set).where(eq(flows.id, flowId))), name).toBe('');
    }
    // A rewrite of exported columns with their own values is not a change either.
    expect(await exportLocksTakenBy((tx) => tx.update(flows).set({ name: 'Live', status: 'enabled' }).where(eq(flows.id, flowId)))).toBe('');
    expect(await exportLocksTakenBy((tx) => tx.update(flowVersions).set({ stepPins: [], preApprovals: [] }).where(eq(flowVersions.id, publicationId)))).toBe('');
    expect(await flowsClock(f.org.id)).toBe(before);
    expect((await api.since(snapshotAt)).data).toEqual([]);

    // The control: the same probe sees an exported change.
    expect(await exportLocksTakenBy((tx) => tx.update(flows).set({ name: 'Renamed' }).where(eq(flows.id, flowId)))).toContain(f.org.id);
    expect((await api.since(snapshotAt)).data.map((r) => r.id)).toEqual([flowId]);
  });

  runDb('every exported flows column moves the clock on its own', async () => {
    const f = await orgFixture();
    const flowId = await insertFlow({ orgId: f.org.id }, 'Columns');
    const moves = async (label: string, write: () => Promise<unknown>) => {
      const before = await flowsClock(f.org.id);
      await write();
      expect(await flowsClock(f.org.id), label).not.toBe(before);
    };
    const update = (set: Partial<typeof flows.$inferInsert>) => () => getTestDb().update(flows).set(set).where(eq(flows.id, flowId));
    await moves('name', update({ name: 'Renamed' }));
    await moves('description', update({ description: 'Now described' }));
    await moves('definition', update({ definition: documentOf('Columns', 7) }));
    await moves('definition_version', update({ definitionVersion: 2 }));
    await moves('enabled_at', update({ enabledAt: new Date('2026-07-01T00:00:00.000Z') }));
    await moves('status', update({ status: 'disabled' }));
    // The live pointer alone: republished from publication 1 to 2.
    const { flowId: live } = await seedEnabledFlow({
      partnerId: f.partner.id, orgId: f.org.id, delegatorUserId: f.user.id, definition: documentOf('Live'), pins: [],
    });
    await getTestDb().insert(flowVersions).values({
      flowId: live, orgId: f.org.id, publicationSeq: 2, definitionVersion: 1, definition: documentOf('Live'), effectiveTier: 1,
      stepPins: [], enabledByUserId: f.user.id,
    });
    await moves('enabled_publication_seq', () => getTestDb().update(flows).set({ enabledPublicationSeq: 2 }).where(eq(flows.id, live)));
  });

  runDb('only the live publication moves the clock', async () => {
    const f = await orgFixture();
    const { flowId, publicationId } = await seedEnabledFlow({
      partnerId: f.partner.id, orgId: f.org.id, delegatorUserId: f.user.id, definition: documentOf('Live'), pins: [],
    });
    // A publication not (yet) pointed at.
    const before = await flowsClock(f.org.id);
    await getTestDb().insert(flowVersions).values({
      flowId, orgId: f.org.id, publicationSeq: 2, definitionVersion: 2, definition: documentOf('Next'), effectiveTier: 1,
      stepPins: [], enabledByUserId: f.user.id,
    });
    expect(await flowsClock(f.org.id)).toBe(before);
    // The live publication's delegator is exported: deleting that user clears it.
    const { snapshotAt } = await exportFor(f.partner.id, [f.org.id]).full();
    await getTestDb().update(flowVersions).set({ enabledByUserId: null }).where(eq(flowVersions.id, publicationId));
    const [record] = (await exportFor(f.partner.id, [f.org.id]).since(snapshotAt)).data;
    expect(record).toMatchObject({ id: flowId, live: { sequence: 1, delegatorId: null } });
    expect((await getTestDb().select({ id: users.id }).from(users).where(eq(users.id, f.user.id)))).toHaveLength(1);
  });

  runDb('a partner-wide change reaches every organization of that partner and no other; an owner move reaches both owners', async () => {
    const partner = await createPartner();
    const a = await createOrganization({ partnerId: partner.id });
    const b = await createOrganization({ partnerId: partner.id });
    const other = await createOrganization({ partnerId: (await createPartner()).id });
    const clocks = async () => ({ a: await flowsClock(a.id), b: await flowsClock(b.id), other: await flowsClock(other.id) });

    const wide = await insertFlow({ partnerId: partner.id }, 'Wide');
    const orgFlow = await insertFlow({ orgId: a.id }, 'Org');
    let before = await clocks();
    await getTestDb().update(flows).set({ name: 'Wide 2' }).where(eq(flows.id, wide));
    let after = await clocks();
    expect(after.a).not.toBe(before.a);
    expect(after.b).not.toBe(before.b);
    expect(after.other).toBe(before.other);

    before = after;
    await getTestDb().update(flows).set({ name: 'Org 2' }).where(eq(flows.id, orgFlow));
    after = await clocks();
    expect(after.a).not.toBe(before.a);
    expect(after.b).toBe(before.b);

    before = after;
    await getTestDb().update(flows).set({ orgId: b.id }).where(eq(flows.id, orgFlow));
    after = await clocks();
    expect(after.a).not.toBe(before.a);
    expect(after.b).not.toBe(before.b);
  });

  runDb('the cursor pages through the whole set once, full and incremental', async () => {
    const partner = await createPartner();
    const orgs = [await createOrganization({ partnerId: partner.id }), await createOrganization({ partnerId: partner.id })];
    const ids = orgs.map((o) => o.id);
    const { snapshotAt } = await exportFor(partner.id, ids).full();
    for (const o of orgs) for (const n of [1, 2]) await insertFlow({ orgId: o.id }, `Flow ${n}`);
    await insertFlow({ partnerId: partner.id }, 'Wide');
    const api = exportFor(partner.id, ids);
    const key = (r: FlowRecord) => `${r.id}:${r.orgId}`;
    const expected = (await api.full()).data.map(key).sort();
    expect(expected).toHaveLength(6);
    for (const filter of ['', `&updatedSince=${encodeURIComponent(snapshotAt)}`]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: Envelope = await api.get(`/flows?limit=2${filter}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        expect(page.data.length).toBeLessThanOrEqual(2);
        expect(page.hasMore).toBe(page.nextCursor !== null);
        seen.push(...page.data.map(key));
        cursor = page.nextCursor;
      } while (cursor && seen.length < 20);
      expect(seen.slice().sort()).toEqual(expected);
    }
  });

  runDb('the migration is idempotent, covers existing and new organizations, and keeps its functions private', async () => {
    const partner = await createPartner();
    const existing = await createOrganization({ partnerId: partner.id });
    expect(await flowsClock(existing.id)).not.toBeNull();
    // An organization from before the migration has no flows row: the backfill adds it.
    await getTestDb().execute(sql`
      DELETE FROM public.partner_export_configuration_org_state WHERE org_id = ${existing.id}::uuid AND resource = 'flows'`);
    await replayMigration(MIGRATION_FILE);
    const backfilled = await flowsClock(existing.id);
    expect(backfilled).not.toBeNull();
    await replayMigration(MIGRATION_FILE);
    expect(await flowsClock(existing.id)).toBe(backfilled);
    expect(await flowsClock((await createOrganization({ partnerId: partner.id })).id)).not.toBeNull();

    const functions = await getTestDb().execute<{ name: string; definer: boolean; config: string; app: boolean; pub: boolean }>(sql`
      SELECT p.proname AS name, p.prosecdef AS definer, array_to_string(p.proconfig, ',') AS config,
        has_function_privilege('breeze_app', p.oid, 'EXECUTE') AS app,
        EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) x
                WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE') AS pub
      FROM pg_catalog.pg_proc p
      WHERE p.proname ~ '^breeze_partner_export_(flows|flow_versions)_(insert|update|delete)$'
         OR p.proname = 'breeze_partner_export_initialize_flow_state'
      ORDER BY p.proname`);
    expect(functions).toHaveLength(7);
    for (const fn of functions) {
      expect(fn, fn.name).toMatchObject({ definer: true, config: 'search_path=pg_catalog, public', app: false, pub: false });
    }
  });
});

/** Columns the platform writes while a flow runs; none is exported. */
const RUN_TIME_WRITES: Record<string, Partial<typeof flows.$inferInsert>> = {
  scheduleCursor: { scheduleLastOccurrenceKey: '2026-07-14T03:00' },
  webhookSecret: { webhookSecretEncrypted: 'sentinel-cipher', webhookSecretFingerprint: 'sentinel-print', webhookSecretRotatedAt: new Date() },
  authFailure: { webhookLastAuthFailureAt: new Date(), webhookLastAuthFailureReason: 'bad_signature' },
  admissionRefusal: { lastAdmissionRefusalAt: new Date(), lastAdmissionRefusalCode: 'flow_monthly_cap_reached' },
  rowStamp: { updatedAt: new Date() },
};
