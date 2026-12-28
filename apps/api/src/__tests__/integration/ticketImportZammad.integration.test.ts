/**
 * The Zammad 7.2.x module end to end (#8313 W5; spec
 * docs/superpowers/specs/api-platform/2026-10-19-ticket-import-modules-design.md
 * §6, §6.8, §8 W5 row): a fake Zammad HTTP server on 127.0.0.1 serving the
 * synthesized fixtures (modules/zammad/__fixtures__, shapes from 7.2.2), the
 * real built-in module, and W4's worker with the real lease (Redis), ledger,
 * writer and window (Postgres, as breeze_app). S3 is faked at its lowest
 * boundary, as in the W4 suites.
 *
 * The source client is the real one, building every URL under the source's
 * https base; only its transport goes to the loopback server
 * (`SourceClientOptions.fetchImpl`, the seam W4's tests use), since
 * loopback stays SSRF-blocked in every mode.
 *
 * Proves: a dry run converts and predicts and writes nothing; an import of
 * the fixture set (statuses, people, categories, tags, notes, inline images
 * and files with their original bytes, skipped files, counters); then a delta
 * pass after the fixture changes loads only the changed tickets and applies a
 * new article and a status change, reports a deleted and a hidden ticket and
 * an edited and a made-internal article, closes a ticket merged between the
 * passes with its note and reports none of its moved articles as deleted.
 */
import './setup';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';

const s3 = vi.hoisted(() => ({ configured: true, objects: new Map<string, Buffer>() }));

vi.mock('../../services/s3Storage', async (orig) => ({
  ...(await orig<typeof import('../../services/s3Storage')>()),
  isS3Configured: () => s3.configured,
  putObjectBuffer: async (key: string, body: Buffer) => { s3.objects.set(key, Buffer.from(body)); },
  deleteObjects: async (keys: readonly string[]) => { for (const key of keys) s3.objects.delete(key); },
}));
vi.mock('../../services/ticketEvents', async (orig) => {
  const actual = await orig<typeof import('../../services/ticketEvents')>();
  const record = async () => undefined;
  return { ...actual, emitTicketEvent: record, enqueueTicketEvent: record };
});

import {
  contactExternalLinks,
  contacts,
  migrationWindows,
  ticketAttachments,
  ticketCategories,
  ticketComments,
  ticketExternalRefs,
  ticketImportItems,
  ticketImportRunIssues,
  ticketLinks,
  tickets,
  users,
} from '../../db/schema';
import { createSourceClient } from '../../services/ticketImport/sourceFetch';
import { ticketImportLimits } from '../../services/ticketImport/importLimits';
import type { SafeFetchInit } from '../../services/urlSafety';
import { normalizeCounters } from '../../services/ticketImport/runReport';
import { clearZammadDirectoryCache, hasZammadDirectory } from '../../services/ticketImport/modules/zammad/directory';
import { __zammadReadingTestHooks } from '../../services/ticketImport/modules/zammad/reading';
import {
  FAKE_ZAMMAD_BASE_URL,
  FAKE_ZAMMAD_TOKEN,
  FakeZammad,
  loadZammadFixtures,
  loopbackFetch,
} from '../../services/ticketImport/modules/zammad/fakeZammad.fixtures';
import { createUser } from './db-utils';
import { drive, ledger, openWindow, runRow, seedImportBase, setMappings, startImportRun, type ImportBase } from './ticketImportFixtures';
import { getTestDb } from './setup';

/** The links a window wrote in import mode (#8313 W2). */
async function importedLinks(windowId: string) {
  return getTestDb().select().from(ticketLinks).where(eq(ticketLinks.migrationWindowId, windowId));
}

const runDb = it.runIf(!!process.env.DATABASE_URL);
const CASE_TIMEOUT = 240_000;
const ZAMMAD_OPTIONS = { priorityMap: { '4': 'urgent' } };

let fake: FakeZammad;
let server: { origin: string; close: () => Promise<void> };

beforeAll(async () => {
  fake = new FakeZammad(loadZammadFixtures('base'));
  server = await fake.listen();
});
afterAll(async () => { await server.close(); });
beforeEach(() => {
  s3.configured = true;
  s3.objects.clear();
  fake.use('base');
  fake.requests.length = 0;
  clearZammadDirectoryCache();
});

/** The worker's source client, its transport sent to the loopback server. */
const deps = {
  sliceDeps: {
    httpFor: (baseUrl: string) => createSourceClient(baseUrl, {
      timeoutMs: 10_000,
      concurrency: 2,
      fetchImpl: loopbackFetch(server.origin) as never,
      sleep: async () => undefined,
    }),
  },
};

type Fx = ImportBase & { categoryId: string; alice: { id: string }; bob: { id: string }; dana: string };

async function seedZammad(): Promise<Fx> {
  const fx = await seedImportBase({
    module: 'zammad',
    label: 'Zammad',
    baseUrl: FAKE_ZAMMAD_BASE_URL,
    credentials: { token: FAKE_ZAMMAD_TOKEN },
    options: ZAMMAD_OPTIONS,
  });
  const db = getTestDb();
  const [category] = await db.insert(ticketCategories).values({ partnerId: fx.partner.id, name: 'Support' }).returning();
  // Owners: Alice active; Bob deactivated in Zammad and disabled here (still eligible, F16); Carol has no user.
  const alice = await createUser({ partnerId: fx.partner.id, orgId: null, email: 'alice.agent@msp.example.test', name: 'Alice Agent' });
  const bob = await createUser({ partnerId: fx.partner.id, orgId: null, email: 'bob.former@msp.example.test', name: 'Bob Former', status: 'disabled' });
  // Requesters: Dana is one contact of Acme; Frank's address two Globex contacts share.
  const [dana] = await db.insert(contacts).values({ orgId: fx.orgA.id, name: 'Dana Customer', email: 'dana@acme.example.test' }).returning();
  await db.insert(contacts).values([
    { orgId: fx.orgB.id, name: 'Frank Shared', email: 'frank@globex.example.test' },
    { orgId: fx.orgB.id, name: 'Globex front desk', email: 'frank@globex.example.test' },
  ]);
  // Zammad org 2 (Acme) and 3 (Globex); org 1 and tickets with no org have no mapping yet.
  await setMappings(fx, {
    orgs: [
      { sourceOrgKey: '2', sourceOrgName: 'Acme Ltd', orgId: fx.orgA.id },
      { sourceOrgKey: '3', sourceOrgName: 'Globex Inc', orgId: fx.orgB.id },
    ],
    categories: [{ sourceGroupKey: '2', sourceGroupName: 'Support', categoryId: category!.id }],
  }, ZAMMAD_OPTIONS);
  return { ...fx, categoryId: category!.id, alice, bob, dana: dana!.id };
}

async function importedTickets(fx: Fx) {
  const rows = await getTestDb()
    .select({
      key: ticketExternalRefs.externalId,
      id: tickets.id,
      orgId: tickets.orgId,
      status: tickets.status,
      priority: tickets.priority,
      assignedTo: tickets.assignedTo,
      requesterContactId: tickets.requesterContactId,
      submitterEmail: tickets.submitterEmail,
      submitterName: tickets.submitterName,
      categoryId: tickets.categoryId,
      tags: tickets.tags,
      description: tickets.description,
      closedAt: tickets.closedAt,
      deletedAt: tickets.deletedAt,
    })
    .from(tickets)
    .innerJoin(ticketExternalRefs, eq(ticketExternalRefs.ticketId, tickets.id))
    .where(eq(ticketExternalRefs.partnerServicePrincipalId, fx.principal.id));
  return new Map(rows.map((r) => [r.key, r]));
}

async function commentsOf(ticketId: string) {
  return getTestDb()
    .select({ id: ticketComments.id, sourceId: ticketComments.importSourceId, content: ticketComments.content, isPublic: ticketComments.isPublic, authorName: ticketComments.authorName })
    .from(ticketComments)
    .where(and(eq(ticketComments.ticketId, ticketId), isNotNull(ticketComments.importSourceId)));
}

async function issuesOf(runId: string) {
  const rows = await getTestDb().select().from(ticketImportRunIssues).where(eq(ticketImportRunIssues.runId, runId));
  return rows.map((i) => `${i.kind}:${i.sourceTicketKey ?? ''}:${i.code ?? ''}`).sort();
}

const requested = (prefix: string) => fake.requestedPaths().filter((p) => p.startsWith(prefix));

describe('the Zammad 7.2.x module through the import worker (fake Zammad over HTTP)', () => {
  runDb('a dry run converts and predicts the fixture set, downloads nothing and writes no ticket or ledger row', async () => {
    const fx = await seedZammad();
    const windowsBefore = await getTestDb().select().from(migrationWindows).where(eq(migrationWindows.partnerId, fx.partner.id));
    const run = await startImportRun(fx, 'dry_run');
    // 114 has 3 counted articles and 6 in all: with the threshold at 5 it is read article by article (review 12).
    __zammadReadingTestHooks.setBigTicketArticles(5);
    let steps: Awaited<ReturnType<typeof drive>> = [];
    try {
      steps = await drive(fx, run.id, { deps });
    } finally {
      __zammadReadingTestHooks.setBigTicketArticles(null);
    }
    expect(steps.at(-1)).toMatchObject({ outcome: 'finished' });

    const row = await runRow(run.id);
    expect(row).toMatchObject({ state: 'completed', kind: 'dry_run', stopReason: null });
    const counters = normalizeCounters(row.counters);
    // 19 tickets; 110 (no org) and 116 (Zammad org 1) have no mapping and no fallback.
    expect(counters.tickets).toMatchObject({ seen: 19, skipped: 2, failed: 0, created: 0 });
    expect(counters.predicted).toMatchObject({
      creates: 17, resumes: 0, invalid: 0,
      // 102's four files; 111's oversized and empty ones are skipped by their declared size.
      attachments: 4, attachmentBytes: 70 + 53 + 70 + 70, attachmentsSkipped: 2,
    });
    // 103's trigger note and 114's three.
    expect(counters.comments.systemSkipped).toBe(4);
    expect(counters.attachments.alternativesIgnored).toBe(1);
    expect(counters.customAttributes).toEqual({ cf_billable: 1, cf_customer_reference: 1 });
    // Raised: 1011 and 1012 on 106, 1018 and 1019 on 109 (moved in, older than their survivor).
    expect(counters.moduleCounts).toEqual({ article_time_raised: 4, body_rendering_error: 1, state_removed: 1 });
    // The merged pair and the chain: three links. A dry run writes nothing, so
    // it counts them as notes; the import writes them (W2, below).
    expect(counters.linksAsNotes).toBe(3);
    expect(counters.ownersUnmatched).toBe(1);
    expect(await issuesOf(run.id)).toEqual(['owner_unmatched:103:5', 'skipped_no_org:110:', 'skipped_no_org:116:']);

    // Unmapped tickets are decided from the list row, never loaded; nothing is downloaded.
    expect(requested('/api/v1/ticket_articles/by_ticket/110')).toEqual([]);
    expect(requested('/api/v1/ticket_attachment/')).toEqual([]);
    expect(requested('/api/v1/ticket_articles/by_ticket/114')).toEqual([]);
    expect(requested('/api/v1/tickets/114?expand=true')).toHaveLength(1);
    expect(requested('/api/v1/ticket_articles/').filter((p) => /^\/api\/v1\/ticket_articles\/\d+$/.test(p))).toHaveLength(6);
    expect(await importedTickets(fx)).toEqual(new Map());
    expect(await getTestDb().select().from(ticketImportItems).where(eq(ticketImportItems.sourceId, fx.sourceId))).toEqual([]);
    expect(await getTestDb().select().from(migrationWindows).where(eq(migrationWindows.partnerId, fx.partner.id))).toEqual(windowsBefore);
    expect(s3.objects.size).toBe(0);
    expect(hasZammadDirectory(fx.sourceId)).toBe(false);
  }, CASE_TIMEOUT);

  runDb('an answer the module cannot read fails only its ticket and is no outage; an unreadable list page stops the run (review 2, 6)', async () => {
    const fx = await seedZammad();
    const window = await openWindow(fx);
    const data = loadZammadFixtures('base');
    const template = data.tickets.find((t) => t.id === 113)!;
    // 101 is fine; 150's row is malformed; 201..221 list fine but their articles are not.
    const broken = Array.from({ length: 21 }, (_, i) => ({ ...template, id: 201 + i, number: String(32001 + i) }));
    data.tickets = [
      data.tickets.find((t) => t.id === 101)!,
      { ...template, id: 150, number: '31050', customer_id: 'not a user' },
      ...broken,
    ];
    for (const t of broken) data.byTicket.set(t.id, [{ id: 'not an article' }] as never);
    fake.use(data);

    const run = await startImportRun(fx, 'import', window.id);
    await drive(fx, run.id, { deps });
    const row = await runRow(run.id);
    // Before: 21 consecutive "outages" stopped the run as source_unavailable.
    expect(row).toMatchObject({ state: 'completed', stopReason: null });
    expect((row.cursor as { sourceFailures?: number }).sourceFailures).toBe(0);
    expect(normalizeCounters(row.counters).tickets).toMatchObject({ seen: 23, created: 1, failed: 22 });
    const items = await ledger(fx.sourceId);
    expect(items.get('101')).toMatchObject({ state: 'imported' });
    expect(items.get('150')).toMatchObject({ state: 'failed', failureCode: 'source_shape_invalid' });
    expect([...items.values()].filter((i) => i.failureCode === 'source_shape_invalid')).toHaveLength(22);
    // The malformed row was never loaded.
    expect(requested('/api/v1/ticket_articles/by_ticket/150')).toEqual([]);

    // A list answer that is not a list cannot be split per row: the run stops, with its own reason.
    const original = fake.handle.bind(fake);
    fake.handle = (method, url, auth) => (url.pathname === '/api/v1/tickets' && url.searchParams.get('per_page') === '100'
      ? { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":"not a list"}') }
      : original(method, url, auth));
    try {
      const stopped = await startImportRun(fx, 'import', window.id);
      await drive(fx, stopped.id, { deps });
      expect(await runRow(stopped.id)).toMatchObject({ state: 'stopped', stopReason: 'source_shape_invalid' });
    } finally {
      fake.handle = original;
    }
  }, CASE_TIMEOUT);

  runDb('an unreadable list row of a ticket already imported keeps it imported and only lists it, run after run (#11296 follow-up)', async () => {
    const fx = await seedZammad();
    const window = await openWindow(fx);
    const data = loadZammadFixtures('base');
    data.tickets = data.tickets.filter((t) => [101, 104].includes(t.id));
    fake.use(data);
    const first = await startImportRun(fx, 'import', window.id);
    await drive(fx, first.id, { deps });
    expect((await ledger(fx.sourceId)).get('104')).toMatchObject({ state: 'imported' });
    const importedVersion = (await ledger(fx.sourceId)).get('104')!.importedVersion;
    const ticketBefore = (await importedTickets(fx)).get('104');
    expect(ticketBefore).toBeDefined();

    // 104's row now lists with an id but is otherwise unreadable, on two runs in a row.
    const broken = loadZammadFixtures('base');
    broken.tickets = [
      broken.tickets.find((t) => t.id === 101)!,
      { ...broken.tickets.find((t) => t.id === 104)!, customer_id: 'not a user' } as never,
    ];
    fake.use(broken);
    for (let pass = 0; pass < 2; pass += 1) {
      fake.requests.length = 0;
      const run = await startImportRun(fx, 'import', window.id);
      await drive(fx, run.id, { deps });
      const row = await runRow(run.id);
      expect(row).toMatchObject({ state: 'completed', stopReason: null });
      // Before: failed source_shape_invalid on every run until the row read again.
      expect(normalizeCounters(row.counters).tickets).toMatchObject({ failed: 0, skipped: 1, unchanged: 1 });
      expect(await issuesOf(run.id)).toEqual(['row_unreadable:104:source_shape_invalid']);
      expect((await ledger(fx.sourceId)).get('104')).toMatchObject({ state: 'imported', importedVersion, failureCode: null, attempts: 0 });
      // Seen by the run: the deletions phase does not probe it, and it is never loaded.
      expect(requested('/api/v1/tickets/104')).toEqual([]);
      expect(requested('/api/v1/ticket_articles/by_ticket/104')).toEqual([]);
    }
    expect((await importedTickets(fx)).get('104')).toEqual(ticketBefore);

    // A row that was never imported still fails as before.
    const fresh = loadZammadFixtures('base');
    fresh.tickets = [
      ...broken.tickets,
      { ...fresh.tickets.find((t) => t.id === 113)!, id: 150, number: '31050', customer_id: 'not a user' } as never,
    ];
    fake.use(fresh);
    const last = await startImportRun(fx, 'import', window.id);
    await drive(fx, last.id, { deps });
    expect((await ledger(fx.sourceId)).get('150')).toMatchObject({ state: 'failed', failureCode: 'source_shape_invalid' });
    expect(await issuesOf(last.id)).toEqual(['failed:150:source_shape_invalid', 'row_unreadable:104:source_shape_invalid']);
  }, CASE_TIMEOUT);

  runDb('a page that shifts between two slices skips no ticket: the runner resumes after the last row, not at a position (review 8)', async () => {
    const fx = await seedZammad();
    const window = await openWindow(fx);
    // Five plain tickets on one page, one ticket per slice.
    const data = loadZammadFixtures('base');
    data.tickets = data.tickets.filter((t) => [101, 104, 106, 113, 119].includes(t.id));
    fake.use(data);
    let listReads = 0;
    const shifting = {
      sliceDeps: {
        limits: { ...ticketImportLimits(), sliceMs: 1 },
        httpFor: (baseUrl: string) => createSourceClient(baseUrl, {
          timeoutMs: 10_000,
          concurrency: 2,
          sleep: async () => undefined,
          fetchImpl: (async (url: string, init?: SafeFetchInit) => {
            if (url.includes('/api/v1/tickets?') && url.includes('per_page=100')) {
              listReads += 1;
              // After 101, 104 and 106 are imported, 101 is deleted: the page shifts left by one.
              if (listReads === 4) fake.data.tickets = fake.data.tickets.filter((t) => t.id !== 101);
            }
            return loopbackFetch(server.origin)(url, init);
          }) as never,
        }),
      },
    };
    const run = await startImportRun(fx, 'import', window.id);
    const steps = await drive(fx, run.id, { deps: shifting });
    expect(steps.filter((s) => s.outcome === 'continue').length).toBeGreaterThanOrEqual(4);
    // With a position, the re-read [104, 106, 113, 119] would have resumed at index 3 and skipped 113.
    expect(normalizeCounters((await runRow(run.id)).counters).tickets).toMatchObject({ created: 5, failed: 0 });
    expect([...(await importedTickets(fx)).keys()].sort()).toEqual(['101', '104', '106', '113', '119']);
  }, CASE_TIMEOUT);

  runDb('an import, then a delta pass after the source changed', async () => {
    const fx = await seedZammad();
    // The fallback org takes the tickets with no org or an unmapped one.
    await setMappings(fx, {
      orgs: [
        { sourceOrgKey: '2', sourceOrgName: 'Acme Ltd', orgId: fx.orgA.id },
        { sourceOrgKey: '3', sourceOrgName: 'Globex Inc', orgId: fx.orgB.id },
        { sourceOrgKey: null, sourceOrgName: null, orgId: fx.orgA.id },
      ],
      categories: [{ sourceGroupKey: '2', sourceGroupName: 'Support', categoryId: fx.categoryId }],
    }, ZAMMAD_OPTIONS);
    const window = await openWindow(fx);

    // ------------------------------------------------------------ bulk
    const bulk = await startImportRun(fx, 'import', window.id);
    await drive(fx, bulk.id, { deps });
    const bulkRow = await runRow(bulk.id);
    expect(bulkRow).toMatchObject({ state: 'completed', stopReason: null });
    const c1 = normalizeCounters(bulkRow.counters);
    expect(c1.tickets).toMatchObject({ seen: 19, created: 19, failed: 0, skipped: 0 });
    expect(c1.attachments).toMatchObject({ written: 4, skipped: 2, bytes: 70 + 53 + 70 + 70, alternativesIgnored: 1 });
    expect(c1.comments.systemSkipped).toBe(4);
    // The merged pair and the chain: three links, written in import mode (W2).
    expect(c1).toMatchObject({ linksWritten: 3, linksAsNotes: 0 });

    const t = await importedTickets(fx);
    expect([...t.keys()].sort()).toEqual(Array.from({ length: 19 }, (_, i) => String(101 + i)));
    // 105 was merged into 106: linked as its duplicate, at the source's time, by the window (§6.6).
    const links = await importedLinks(window.id);
    expect(links).toHaveLength(3);
    expect(links.every((l) => l.linkType === 'duplicate_of')).toBe(true);
    expect(links.map((l) => [l.sourceTicketId, l.targetTicketId])).toContainEqual([t.get('105')!.id, t.get('106')!.id]);
    const status = Object.fromEntries([...t].map(([k, v]) => [k, v.status]));
    expect(status).toEqual({
      101: 'open', 102: 'closed', 103: 'pending', 104: 'resolved', 105: 'closed', 106: 'open', 107: 'closed',
      108: 'closed', 109: 'open', 110: 'new', 111: 'open', 112: 'closed', 113: 'open', 114: 'open', 115: 'closed',
      116: 'open', 117: 'on_hold', 118: 'open', 119: 'open',
    });
    expect(t.get('101')).toMatchObject({
      orgId: fx.orgA.id, assignedTo: fx.alice.id, requesterContactId: fx.dana, categoryId: fx.categoryId, tags: ['printer', 'network'], priority: 'normal',
    });
    // A deactivated owner is still an eligible assignee; an owner with no user leaves the ticket unassigned.
    expect(t.get('102')).toMatchObject({ assignedTo: fx.bob.id, priority: 'high' });
    expect(t.get('103')).toMatchObject({ orgId: fx.orgB.id, assignedTo: null, requesterContactId: null, submitterEmail: 'frank@globex.example.test', categoryId: null });
    expect(t.get('104')!.priority).toBe('urgent');
    expect(t.get('110')!.orgId).toBe(fx.orgA.id);
    expect(t.get('111')).toMatchObject({ requesterContactId: null, submitterEmail: null, submitterName: 'Eve Nomail' });

    const c103 = await commentsOf(t.get('103')!.id);
    expect(c103.find((c) => c.sourceId === 'note:103:owner:5')).toMatchObject({ isPublic: false, content: 'Owner in Zammad: Carol Gone <carol.gone@former.example.test>' });
    expect(c103.find((c) => c.sourceId === 'note:103:pending:3:2026-11-20T09:00:00.000Z')?.content).toBe('Pending reminder in Zammad: 2026-11-20 09:00 UTC');
    expect(c103.map((c) => c.sourceId)).not.toContain('article:1007');
    const c105 = await commentsOf(t.get('105')!.id);
    expect(c105.map((c) => [c.sourceId, c.content]).sort()).toEqual([
      ['note:105:merged:106', 'Merged into Zammad #31006.'],
      ['note:105:time:10', 'Time accounted in Zammad: 10 minutes'],
    ]);

    // Files: originals (never the view=inline copy), on the right comments; an inline image is a
    // placeholder in the text and a file of its comment (decision 4).
    const files = await getTestDb()
      .select({ sourceId: ticketAttachments.importSourceId, key: ticketAttachments.storageKey, commentId: ticketAttachments.commentId })
      .from(ticketAttachments)
      .where(eq(ticketAttachments.ticketId, t.get('102')!.id));
    expect(files.map((f) => f.sourceId).sort()).toEqual(['attachment:5001', 'attachment:5003', 'attachment:5004', 'attachment:5007']);
    expect(t.get('102')!.description).toContain('[image: screenshot.png]');
    expect(t.get('102')!.description).not.toContain('tracker.example.net');
    const original = loadZammadFixtures('base').files.get(5001)!;
    expect(s3.objects.get(files.find((f) => f.sourceId === 'attachment:5001')!.key!)!.equals(original)).toBe(true);
    expect(requested('/api/v1/ticket_attachment/').sort()).toEqual([
      '/api/v1/ticket_attachment/102/1004/5001', '/api/v1/ticket_attachment/102/1004/5003',
      '/api/v1/ticket_attachment/102/1005/5004', '/api/v1/ticket_attachment/102/1005/5007',
    ]);
    const c102 = await commentsOf(t.get('102')!.id);
    const filesComment = c102.find((c) => c.sourceId === 'article-files:1004')!;
    expect(filesComment.content).toBe('Attachments from the original message.');
    expect(files.filter((f) => f.commentId === filesComment.id).map((f) => f.sourceId).sort()).toEqual(['attachment:5001', 'attachment:5003']);
    expect(await issuesOf(bulk.id)).toEqual(expect.arrayContaining(['attachments_skipped:111:empty', 'attachments_skipped:111:too_large', 'owner_unmatched:103:5']));

    // The run ended: the module kept nothing of the source's people (review 11).
    expect(hasZammadDirectory(fx.sourceId)).toBe(false);
    const ledgerAfterBulk = await ledger(fx.sourceId);
    expect([...ledgerAfterBulk.values()].every((i) => i.state === 'imported' && i.importedVersion === i.seenVersion)).toBe(true);

    // ----------------------------------------------------------- delta
    fake.use('delta');
    fake.requests.length = 0;
    // The bulk run's end dropped the source's directory here (review 11): the
    // delta reads the people as they are now (Carol, 103's owner, was renamed).
    const delta = await startImportRun(fx, 'import', window.id);
    await drive(fx, delta.id, { deps });
    const deltaRow = await runRow(delta.id);
    expect(deltaRow).toMatchObject({ state: 'completed', stopReason: null });
    const c2 = normalizeCounters(deltaRow.counters);
    // 112 is deleted and 115 hidden: the list shows 17; eight of them changed.
    expect(c2.tickets).toMatchObject({ seen: 17, unchanged: 9, resumed: 8, created: 0, failed: 0 });
    expect(c2).toMatchObject({ deletedInSource: 1, hiddenInSource: 1, commentsMissingInSource: 0, commentsChangedInSource: 2 });
    // The two merges between the passes (113 into 106, 118 into 119) are linked too.
    expect(c2).toMatchObject({ linksWritten: 2, linksAsNotes: 0 });
    // Only the changed tickets were loaded; the rest cost their list row.
    expect(requested('/api/v1/ticket_articles/by_ticket/').sort()).toEqual([
      '/api/v1/ticket_articles/by_ticket/101', '/api/v1/ticket_articles/by_ticket/102', '/api/v1/ticket_articles/by_ticket/103', '/api/v1/ticket_articles/by_ticket/104',
      '/api/v1/ticket_articles/by_ticket/106', '/api/v1/ticket_articles/by_ticket/113', '/api/v1/ticket_articles/by_ticket/118', '/api/v1/ticket_articles/by_ticket/119',
    ]);
    // The deletions probe: one GET each for the tickets the list no longer shows.
    expect(requested('/api/v1/tickets/').filter((p) => /^\/api\/v1\/tickets\/\d+$/.test(p)).sort()).toEqual(['/api/v1/tickets/112', '/api/v1/tickets/115']);
    // Every changed ticket's article count (System included) is read before its articles.
    expect(requested('/api/v1/tickets/').filter((p) => p.endsWith('?expand=true'))).toHaveLength(8);

    // No comments_changed for 103: its owner note moved with the rename, but it is module output (review 10).
    expect(await issuesOf(delta.id)).toEqual([
      'comments_changed:101:made_internal',
      'comments_changed:102:changed',
      'deleted_in_source:112:',
      'hidden_in_source:115:',
      'owner_unmatched:103:5',
    ]);

    const t2 = await importedTickets(fx);
    // 103 changed (a new SMS) and its owner, who has no user, was renamed in Zammad: the owner
    // note is module output, kept as written and never reported as a change in the source.
    const c103After = await commentsOf(t2.get('103')!.id);
    expect(c103After.map((c) => c.sourceId)).toContain('article:1048');
    expect(c103After.find((c) => c.sourceId === 'note:103:owner:5')!.content).toBe('Owner in Zammad: Carol Gone <carol.gone@former.example.test>');
    // A new article on 101; a status change on 104 (Zammad closed it).
    expect((await commentsOf(t2.get('101')!.id)).map((c) => c.sourceId)).toContain('article:1040');
    expect(t2.get('104')!.status).toBe('closed');
    // 113, merged into 106 between the passes: closed with its note; its
    // articles moved to 106 are neither reported deleted nor written twice.
    expect(t2.get('113')).toMatchObject({ status: 'closed', assignedTo: null });
    const c113 = await commentsOf(t2.get('113')!.id);
    expect(c113.map((c) => c.sourceId).sort()).toEqual(['article:1026', 'note:113:merged:106']);
    expect(c113.find((c) => c.sourceId === 'note:113:merged:106')!.content).toBe('Merged into Zammad #31006.');
    const moved = await getTestDb().select({ ticketId: ticketComments.ticketId, sourceId: ticketComments.importSourceId }).from(ticketComments)
      .where(inArray(ticketComments.importSourceId, ['article:1025', 'article:1026']));
    // 1026 was a comment on 113: the survivor's resume skips it (present elsewhere).
    // 1025 was 113's description, never a comment: it joins 106's thread, as in Zammad,
    // and 113's description converges with the source, which now has none.
    expect(moved.map((m) => [m.sourceId, m.ticketId]).sort()).toEqual([
      ['article:1025', t2.get('106')!.id],
      ['article:1026', t2.get('113')!.id],
    ]);
    expect(t2.get('113')!.description).toBe('');

    // 118, OLDER than 119, merged into the already-imported 119 between the
    // passes: the survivor keeps its own description and its comments, and
    // nothing is written twice. 1044 was a comment on 118 (skipped on 119);
    // 1043 was 118's description, never a comment: it joins 119's thread
    // once, at 119's creation, and 118 is handled like 113.
    expect(t2.get('119')!.description).toBe(t.get('119')!.description);
    expect(t2.get('119')!.description).toBe('To: support@msp.example.test\n\nJammed again, second ticket.');
    const c119Before = await commentsOf(t.get('119')!.id);
    const c119 = await commentsOf(t2.get('119')!.id);
    expect(c119.map((c) => c.sourceId).sort()).toEqual(['article:1043', 'article:1046']);
    expect(c119.find((c) => c.sourceId === 'article:1046')!.content).toBe(c119Before.find((c) => c.sourceId === 'article:1046')!.content);
    expect(t2.get('118')).toMatchObject({ status: 'closed', description: '' });
    // Both merges between the passes are links now (W2), beside the bulk pass's three.
    const deltaLinks = (await importedLinks(window.id)).map((l) => [l.sourceTicketId, l.targetTicketId]);
    expect(deltaLinks).toHaveLength(5);
    expect(deltaLinks).toEqual(expect.arrayContaining([[t2.get('113')!.id, t2.get('106')!.id], [t2.get('118')!.id, t2.get('119')!.id]]));
    expect((await commentsOf(t2.get('118')!.id)).map((c) => c.sourceId).sort()).toEqual(['article:1044', 'note:118:merged:119']);
    const once = await getTestDb().select({ sourceId: ticketComments.importSourceId }).from(ticketComments)
      .where(inArray(ticketComments.importSourceId, ['article:1043', 'article:1044', 'article:1045', 'article:1046']));
    expect(once.map((r) => r.sourceId).sort()).toEqual(['article:1043', 'article:1044', 'article:1046']);
    // Nothing is ever deleted in Breeze.
    expect([...t2.values()].every((x) => x.deletedAt === null)).toBe(true);
    const items = await ledger(fx.sourceId);
    expect(items.get('112')).toMatchObject({ state: 'deleted_in_source' });
    expect(items.get('115')).toMatchObject({ state: 'hidden_in_source' });
    expect(items.get('113')).toMatchObject({ state: 'imported', importedVersion: '2026-09-03T10:00:00.000Z' });
    // No file was downloaded again.
    expect(requested('/api/v1/ticket_attachment/')).toEqual([]);
  }, CASE_TIMEOUT);

  // W4b (spec 2026-10-19 §5.13, §6.4): "create missing requester contacts" on.
  runDb('with created contacts on: one contact per requester and org across the bulk and delta passes; shared and empty addresses stay display-only; no owner becomes a user', async () => {
    const fx = await seedZammad();
    // Dana has no contact this time; Frank's address is still shared by two Globex contacts.
    await getTestDb().delete(contacts).where(eq(contacts.id, fx.dana));
    const options = { ...ZAMMAD_OPTIONS, createRequesterContacts: true };
    await setMappings(fx, {
      orgs: [
        { sourceOrgKey: '2', sourceOrgName: 'Acme Ltd', orgId: fx.orgA.id },
        { sourceOrgKey: '3', sourceOrgName: 'Globex Inc', orgId: fx.orgB.id },
        { sourceOrgKey: null, sourceOrgName: null, orgId: fx.orgA.id },
      ],
      categories: [{ sourceGroupKey: '2', sourceGroupName: 'Support', categoryId: fx.categoryId }],
    }, options);
    // Ordered: the comparison below is about which users exist, and Postgres returns unordered rows in any order.
    const usersBefore = await getTestDb().select({ id: users.id }).from(users).where(eq(users.partnerId, fx.partner.id)).orderBy(users.id);

    // The dry run predicts Dana, Grace (110, the fallback) and Ivan (116, the fallback), once each, in Acme.
    const dry = await startImportRun(fx, 'dry_run');
    await drive(fx, dry.id, { deps });
    expect(normalizeCounters((await runRow(dry.id)).counters).predicted.contactsToCreate).toEqual({ [fx.orgA.id]: 3 });

    const window = await openWindow(fx);
    const bulk = await startImportRun(fx, 'import', window.id);
    await drive(fx, bulk.id, { deps });
    const c1 = normalizeCounters((await runRow(bulk.id)).counters);
    expect(c1.tickets).toMatchObject({ created: 19, failed: 0 });
    expect(c1.contactsCreated).toBe(3);

    const created = await getTestDb()
      .select({ id: contacts.id, orgId: contacts.orgId, name: contacts.name, email: contacts.email, roles: contacts.roles, key: contactExternalLinks.externalId })
      .from(contactExternalLinks)
      .innerJoin(contacts, eq(contacts.id, contactExternalLinks.contactId))
      .where(eq(contactExternalLinks.system, `ticket-import:${fx.sourceId}`));
    expect(created.map((c) => [c.key, c.orgId, c.name, c.email, c.roles]).sort()).toEqual([
      ['10', fx.orgA.id, 'Dana Customer', 'dana@acme.example.test', []],
      ['13', fx.orgA.id, 'Grace Solo', 'grace@solo.example.org', []],
      ['14', fx.orgA.id, 'Ivan Foundation', 'ivan@foundation.example.test', []],
    ]);
    const dana = created.find((c) => c.key === '10')!;
    const t = await importedTickets(fx);
    for (const key of ['101', '102', '104', '107', '108', '109', '112', '113', '114', '115', '117', '118', '119']) {
      expect(t.get(key)!.requesterContactId, key).toBe(dana.id);
    }
    // Frank: two contacts share the address, so display-only; Eve has no address.
    expect(t.get('103')).toMatchObject({ requesterContactId: null, submitterEmail: 'frank@globex.example.test', assignedTo: null });
    expect(t.get('111')).toMatchObject({ requesterContactId: null, submitterEmail: null, submitterName: 'Eve Nomail' });
    expect(await getTestDb().select().from(contacts).where(eq(contacts.email, 'frank@globex.example.test'))).toHaveLength(2);
    // Carol, 103's owner, matches no user: the ticket is unassigned with the note, and no user is created.
    const c103 = await commentsOf(t.get('103')!.id);
    expect(c103.find((c) => c.sourceId === 'note:103:owner:5')!.content).toBe('Owner in Zammad: Carol Gone <carol.gone@former.example.test>');
    expect(await getTestDb().select({ id: users.id }).from(users).where(eq(users.partnerId, fx.partner.id)).orderBy(users.id)).toEqual(usersBefore);
    expect(await getTestDb().select().from(contacts).where(eq(contacts.email, 'carol.gone@former.example.test'))).toEqual([]);

    // The delta pass resumes the changed tickets and creates nothing.
    fake.use('delta');
    const delta = await startImportRun(fx, 'import', window.id);
    await drive(fx, delta.id, { deps });
    const c2 = normalizeCounters((await runRow(delta.id)).counters);
    expect(c2.tickets).toMatchObject({ resumed: 8, created: 0, failed: 0 });
    expect(c2.contactsCreated).toBe(0);
    expect(await getTestDb().select().from(contactExternalLinks).where(eq(contactExternalLinks.system, `ticket-import:${fx.sourceId}`))).toHaveLength(3);
    expect(await getTestDb().select().from(contacts).where(eq(contacts.email, 'dana@acme.example.test'))).toHaveLength(1);
  }, CASE_TIMEOUT);
});
