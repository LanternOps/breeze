import './setup';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { NetworkContextFull } from '@breeze/shared';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { topologyPositiveKeys } from '../../services/topology/collectionFactKeys';
import { withoutPerHostRows } from '../../services/topology/perHostRows';
import { publishTopologyBuild } from '../../services/topology/publish';
import { topologyIngestFixture } from '../helpers/topologyIngest';
import { replayMigration } from './replayMigration';
import { orgContext } from './topology-fixtures';

const MIGRATION = '2027-02-28-233000-topology-per-host-rows.sql';
const TRAFFIC = '198.51.100.77/32';
const CONFIGURED = '203.0.113.9/32';
const UP_GATEWAY_HOST = 0x7, WASCLONED = 0x20000, STATIC = 0x800;

type Fixture = Awaited<ReturnType<typeof topologyIngestFixture>>;

/** The fixture report as a Mac sends it: its context key, and two host routes. */
function asMac(report: NetworkContextFull) {
  for (const context of report.contextManifest.contexts) context.contextKey = 'darwin:default';
  for (const section of report.sections) section.contextKey = 'darwin:default';
  const routes = report.sections.find((section) => section.kind === 'routes')!;
  if (routes.kind !== 'routes') throw new Error('unreachable');
  const base = routes.rows[0]!;
  routes.rows.push(
    { ...base, rowKey: 'traffic', destinationPrefix: TRAFFIC, osFlags: UP_GATEWAY_HOST | WASCLONED },
    { ...base, rowKey: 'configured', destinationPrefix: CONFIGURED, osFlags: UP_GATEWAY_HOST | STATIC },
  );
  routes.rowCount = routes.rows.length;
}

/** Everything the two tables hold, as text. */
const stored = (f: Fixture) => withDbAccessContext(orgContext(f.orgId), async () => {
  const [row] = await db.execute<{ sources: string; runs: string }>(sql`SELECT
    (SELECT string_agg(to_jsonb(s)::text, ' ') FROM topology_collection_sources s) AS sources,
    (SELECT string_agg(to_jsonb(r)::text, ' ') FROM topology_collection_runs r) AS runs`);
  return row!;
});
const routeRuns = (f: Fixture) => withDbAccessContext(orgContext(f.orgId), async () => [...await db.execute<{ row_count: number; section: unknown }>(
  sql`SELECT row_count, snapshot->'section' AS section FROM topology_collection_runs WHERE snapshot->'section'->>'kind' = 'routes' ORDER BY sequence`)]);
const withRows = (count: number) => ({ row_count: count, section: expect.objectContaining({ rowCount: count }) });
/** The routes and the neighbors a report can hold, for each system: some stay and some go. */
function sectionsOfEverySystem(report: NetworkContextFull) {
  const routes = report.sections.find((section) => section.kind === 'routes')!;
  if (routes.kind !== 'routes') throw new Error('unreachable');
  const route = (osFlags: number, i: number) => ({ ...routes.rows[0]!, rowKey: `route-${i}`, osFlags });
  const neighbor = (state: 'unknown' | 'failed' | 'reachable', mac: string | null, i: number) => ({ rowKey: `neighbor-${i}`,
    address: `2001:db8::${i + 1}`, family: 'ipv6' as const, zone: null, interfaceKey: 'if', mac, state, isRouter: false });
  return ['darwin:default', 'linux:4026531840', 'windows:1'].flatMap((contextKey) => {
    const rows = [0, 0x7, 0x4, 0x10, 0x14, 0x20004, 0x20003, 0x200, 0x805, 0xffffffff].map(route);
    const neighbors = [neighbor('unknown', null, 0), neighbor('unknown', '00:00:5e:00:53:01', 1), neighbor('failed', null, 2), neighbor('reachable', '00:00:5e:00:53:02', 3)];
    return [{ ...routes, contextKey, rows, rowCount: rows.length }, { ...routes, kind: 'neighbors' as const, contextKey, rows: neighbors, rowCount: neighbors.length }];
  });
}
const VANISHED = 'linux:4026532001';
/** A Linux computer with one more network namespace, which has neighbors of its own. */
function withSecondNamespace(report: NetworkContextFull) {
  for (const context of report.contextManifest.contexts) context.contextKey = 'linux:4026531840';
  for (const section of report.sections) section.contextKey = 'linux:4026531840';
  report.contextManifest.contexts.push({ contextKey: VANISHED, families: ['ipv4'] });
  report.sections.push(...structuredClone(report.sections).map((section) => ({ ...section, contextKey: VANISHED })));
  const neighbors = report.sections.find((section) => section.kind === 'neighbors' && section.contextKey === VANISHED)!;
  if (neighbors.kind !== 'neighbors') throw new Error('unreachable');
  neighbors.rows.push({ rowKey: 'if-1:192.0.2.77', address: '192.0.2.77', family: 'ipv4', zone: null, interfaceKey: 'if-1', mac: '00:00:5e:00:53:01', state: 'reachable', isRouter: false });
  neighbors.rowCount = 1;
}
const inFirstNamespace = (report: NetworkContextFull) => {
  withSecondNamespace(report);
  report.contextManifest.contexts = report.contextManifest.contexts.filter((context) => context.contextKey !== VANISHED);
  report.sections = report.sections.filter((section) => section.contextKey !== VANISHED);
};
/** What the runs and the sources of the vanished namespace hold next to their section. */
const vanishedKeys = (f: Fixture, protocol: string) => withDbAccessContext(orgContext(f.orgId), async () => {
  const [row] = await db.execute<{ runs: unknown[]; published: unknown; known: string[]; missed: string[] }>(sql`SELECT
    (SELECT jsonb_agg(r.snapshot->'_knownKeys' ORDER BY r.sequence) FROM topology_collection_runs r WHERE r.source_id = s.id) AS runs,
    s.published_baseline->'_knownKeys' AS published, s.current_baseline->'_knownKeys' AS known, s.pending_misses->'active'->0->'rowKeys' AS missed
    FROM topology_collection_sources s WHERE s.context_key = ${VANISHED} AND s.protocol = ${protocol}`);
  return row!;
});
const publish = (f: Fixture) => withDbAccessContext(orgContext(f.orgId), async () => {
  const [state] = await db.execute<{ fence: string; revision: string }>(sql`SELECT build_fence::text AS fence, dirty_revision::text AS revision FROM topology_site_state`);
  return publishTopologyBuild({ orgId: f.orgId, siteId: f.siteId }, { buildFence: state!.fence, inputRevision: state!.revision, nodes: [], relationships: [], bindings: [] });
});
/** Reports both namespaces and then only the first, and publishes each time. */
async function ingestVanishedNamespace(f: Fixture) {
  expect((await f.ingest(f.full('1', -600_000, withSecondNamespace))).accepted).toBe(true);
  expect((await publish(f)).published).toBe(true);
  // A device may store two changed sections at once, so only two sources of the namespace stay.
  await withSystemDbAccessContext(() => db.execute(sql`DELETE FROM topology_collection_sources
    WHERE context_key = ${VANISHED} AND protocol NOT IN ('routes', 'neighbors')`));
  expect((await f.ingest(f.full('2', -200_000, inFirstNamespace))).accepted).toBe(true);
  expect((await publish(f)).published).toBe(true);
}
const confirmation = (f: Fixture, base: NetworkContextFull, sequence: string) => ({
  version: 1, reportKind: 'unchanged', producerEpoch: f.producer.producerEpoch, sequence, snapshotId: crypto.randomUUID(),
  baseSnapshotId: base.snapshotId, capturedAt: new Date().toISOString(), captureAgeAtSendMs: 0, expectedIntervalSeconds: 300,
  contentDigest: base.contentDigest,
});

describe('rows about single remote hosts', () => {
  it('are not stored, and the next unchanged report is still accepted', async () => {
    const f = await topologyIngestFixture();
    const report = f.full('1', -600_000, asMac);
    const receipt = await f.ingest(report);
    expect(receipt).toMatchObject({ accepted: true, contentDigest: report.contentDigest });

    const after = await stored(f);
    for (const text of [after.sources, after.runs]) {
      expect(text).toContain(CONFIGURED);
      expect(text).not.toContain(TRAFFIC);
    }
    expect(await routeRuns(f)).toEqual([withRows(2)]);
    expect(await f.ingest(confirmation(f, report, '2'))).toMatchObject({ accepted: true });
  });

  it('stored by an API that still ran after the migration are gone with the next unchanged report', async () => {
    const f = await topologyIngestFixture();
    const report = f.full('1', -600_000, asMac);
    expect((await f.ingest(report)).accepted).toBe(true);
    const reported = report.sections.find((s) => s.kind === 'routes')!;
    const everyKey = topologyPositiveKeys(reported);
    const keptKeys = topologyPositiveKeys(withoutPerHostRows(reported));
    await withSystemDbAccessContext(async () => {
      const section = sql`${JSON.stringify(reported)}::text::jsonb`;
      await db.execute(sql`UPDATE topology_collection_sources SET
        current_baseline = jsonb_set(current_baseline, '{section}', ${section}) || jsonb_build_object('_knownKeys', ${JSON.stringify(everyKey)}::text::jsonb),
        published_baseline = jsonb_build_object('section', ${section}) WHERE protocol = 'routes'`);
      await db.execute(sql`UPDATE topology_collection_sources SET current_baseline = jsonb_set(current_baseline, '{sections}',
        ${JSON.stringify(report.sections)}::text::jsonb) WHERE protocol = 'envelope'`);
    });
    expect((await stored(f)).sources.split(TRAFFIC)).toHaveLength(4);
    expect(await f.ingest(confirmation(f, report, '2'))).toMatchObject({ accepted: true });
    const after = await stored(f);
    expect(after.sources).not.toContain(TRAFFIC);
    for (const key of everyKey) {
      if (keptKeys.includes(key)) expect(after.sources).toContain(key);
      else expect(after.sources).not.toContain(key);
    }
  });

  it('stored in the history by such an API are not published', async () => {
    const f = await topologyIngestFixture();
    const report = f.full('1', -600_000, asMac);
    expect((await f.ingest(report)).accepted).toBe(true);
    await withSystemDbAccessContext(async () => {
      const section = sql`${JSON.stringify(report.sections.find((s) => s.kind === 'routes'))}::text::jsonb`;
      const routeRun = sql`snapshot->'section'->>'kind' = 'routes'`;
      await db.execute(sql`INSERT INTO topology_collection_runs SELECT (jsonb_populate_record(r, jsonb_build_object('id', gen_random_uuid(),
        'snapshot_id', gen_random_uuid(), 'sequence', '0', 'snapshot', jsonb_set(r.snapshot, '{section}', ${section})))).*
        FROM topology_collection_runs r WHERE ${routeRun}`);
      await db.execute(sql`UPDATE topology_collection_runs SET materialized_at = now() WHERE ${routeRun} AND sequence = 1`);
    });
    expect((await publish(f)).published).toBe(true);
    const [routes] = await withDbAccessContext(orgContext(f.orgId), () => db.execute<{ baseline: string }>(
      sql`SELECT published_baseline::text AS baseline FROM topology_collection_sources WHERE protocol = 'routes'`));
    expect(routes!.baseline).toContain(CONFIGURED);
    expect(routes!.baseline).not.toContain(TRAFFIC);
  });

  it('are removed from stored reports by the migration, which changes nothing else and can run twice', async () => {
    const f = await topologyIngestFixture();
    const report = f.full('1', -600_000, asMac);
    expect((await f.ingest(report)).accepted).toBe(true);
    const [clean] = await routeRuns(f);
    const reported = report.sections.find((s) => s.kind === 'routes')!;
    const everyKey = topologyPositiveKeys(reported);
    const trafficKeys = everyKey.filter((key) => !topologyPositiveKeys(withoutPerHostRows(reported)).includes(key));
    expect(trafficKeys).toHaveLength(2);
    const withdrawable = everyKey[1]!;
    const everySystem = sectionsOfEverySystem(report);

    // What an earlier release stored: the rows in every place that keeps a report.
    await withSystemDbAccessContext(async () => {
      const section = sql`${JSON.stringify(report.sections.find((s) => s.kind === 'routes'))}::text::jsonb`;
      const whole = sql`${JSON.stringify(report)}::text::jsonb`;
      await db.execute(sql`UPDATE topology_collection_sources SET
        current_baseline = jsonb_set(current_baseline, '{section}', ${section}) || jsonb_build_object('_knownKeys', ${JSON.stringify(everyKey)}::text::jsonb),
        published_baseline = jsonb_build_object('section', ${section}, '_rowRelationships', jsonb_build_object(${withdrawable}::text, '[]'::jsonb)),
        pending_misses = jsonb_build_object('lifecycle', '[]'::jsonb,
          'active', jsonb_build_array(jsonb_build_object('generation', 'a', 'rowKeys', ${JSON.stringify(trafficKeys)}::text::jsonb)),
          'transitions', jsonb_build_array(jsonb_build_object('generation', 't', 'rowKeys', ${JSON.stringify(everyKey)}::text::jsonb)))
        WHERE protocol = 'routes'`);
      await db.execute(sql`UPDATE topology_collection_sources SET current_baseline = jsonb_set(current_baseline, '{sections}', ${whole}->'sections'),
        retry_candidate = ${whole} WHERE protocol = 'envelope'`);
      // History cannot be edited, so the old report is one more row of it.
      await db.execute(sql`INSERT INTO topology_collection_runs SELECT (jsonb_populate_record(r, jsonb_build_object('id', gen_random_uuid(),
        'snapshot_id', gen_random_uuid(), 'sequence', '0', 'row_count', 3, 'snapshot', jsonb_set(r.snapshot, '{section}', ${section})))).*
        FROM topology_collection_runs r WHERE r.snapshot->'section'->>'kind' = 'routes'`);
      await db.execute(sql`UPDATE topology_collection_sources SET retry_candidate = jsonb_build_object('sections',
        ${whole}->'sections' || ${JSON.stringify(everySystem)}::text::jsonb) WHERE protocol = 'envelope'`);
    });
    const before = await stored(f);
    expect(before.sources.split(TRAFFIC)).toHaveLength(5);
    expect(before.runs).toContain(TRAFFIC);
    expect(await routeRuns(f)).toEqual([withRows(3), clean]);

    await replayMigration(MIGRATION);
    const migrated = await stored(f);
    expect(migrated.sources).not.toContain(TRAFFIC);
    expect(migrated.sources.split(CONFIGURED)).toHaveLength(5);
    expect(migrated.runs).not.toContain(TRAFFIC);
    expect(await routeRuns(f)).toEqual([clean, clean]);
    // A key is a hash of its row: it would still name the host.
    for (const key of trafficKeys) expect(migrated.sources).not.toContain(key);
    const [kept] = await withDbAccessContext(orgContext(f.orgId), () => db.execute<{ known: string[]; misses: unknown; sections: unknown[] }>(sql`SELECT
      s.current_baseline->'_knownKeys' AS known, s.pending_misses AS misses,
      (SELECT e.retry_candidate->'sections' FROM topology_collection_sources e WHERE e.protocol = 'envelope') AS sections
      FROM topology_collection_sources s WHERE s.protocol = 'routes'`));
    expect(kept!.known).toEqual([withdrawable]);
    expect(kept!.misses).toEqual({ lifecycle: [], active: [], transitions: [{ generation: 't', rowKeys: [withdrawable] }] });
    // The migration and the API apply one rule.
    expect(kept!.sections.slice(-everySystem.length)).toEqual(everySystem.map((section) => withoutPerHostRows(section)));
    expect(await f.ingest(confirmation(f, report, '2'))).toMatchObject({ accepted: true });

    const settled = await stored(f);
    await replayMigration(MIGRATION);
    expect(await stored(f)).toEqual(settled);

    // The trigger that protects the history is on again.
    await expect(withSystemDbAccessContext(() => db.execute(sql`UPDATE topology_collection_runs SET row_count = 9`))).rejects.toThrow();
  });

  it('the empty report for a vanished namespace carries no row keys, and its rows still count as missed', async () => {
    const f = await topologyIngestFixture();
    await ingestVanishedNamespace(f);
    expect(await vanishedKeys(f, 'neighbors')).toEqual({ runs: [null, null], published: null, known: ['if-1:192.0.2.77'], missed: ['if-1:192.0.2.77'] });
  });

  it('the row keys that such an empty report carries are removed by the migration', async () => {
    const f = await topologyIngestFixture();
    await ingestVanishedNamespace(f);
    const clean = await vanishedKeys(f, 'routes');
    // The report of an earlier release: no rows, but the keys of all that the source had seen.
    const keys = ['if-1:192.0.2.77', 'if-1:198.51.100.77', 'f'.repeat(64)];
    const known = sql`jsonb_build_object('_knownKeys', ${JSON.stringify(keys)}::text::jsonb)`;
    await withSystemDbAccessContext(async () => {
      const vanished = sql`context_key = ${VANISHED} AND protocol IN ('routes', 'neighbors')`;
      await db.execute(sql`UPDATE topology_collection_sources SET published_baseline = published_baseline || ${known},
        current_baseline = current_baseline || jsonb_build_object('_knownKeys', (current_baseline->'_knownKeys') || (${known}->'_knownKeys')) WHERE ${vanished}`);
      await db.execute(sql`INSERT INTO topology_collection_runs SELECT (jsonb_populate_record(r, jsonb_build_object('id', gen_random_uuid(),
        'snapshot_id', gen_random_uuid(), 'sequence', '3', 'snapshot', r.snapshot || ${known}))).*
        FROM topology_collection_runs r JOIN topology_collection_sources s ON s.id = r.source_id WHERE s.${vanished} AND r.sequence = 2`);
    });
    for (const protocol of ['neighbors', 'routes']) expect(await vanishedKeys(f, protocol)).toMatchObject({ runs: [null, null, keys], published: keys });

    await replayMigration(MIGRATION);
    for (const protocol of ['neighbors', 'routes'] as const) {
      const migrated = await vanishedKeys(f, protocol);
      expect(migrated).toMatchObject({ runs: [null, null, null], published: null });
      // Only a key with a published relationship has something to withdraw.
      expect(migrated.known).toEqual(protocol === 'routes' ? clean.missed.filter((key) => key !== 'default-route') : []);
    }
    const migrated = await stored(f);
    for (const text of [migrated.sources, migrated.runs]) expect(text).not.toContain('198.51.100.77');

    await replayMigration(MIGRATION);
    expect(await stored(f)).toEqual(migrated);
  });

  it('a default route that was not yet published when the migration ran is withdrawn when it is gone', async () => {
    const f = await topologyIngestFixture();
    const defaultRoute = async () => (await withDbAccessContext(orgContext(f.orgId), () => db.execute<{ lifecycle: string }>(sql`SELECT p.lifecycle
      FROM topology_relationship_support p JOIN topology_collection_sources s ON s.id = p.source_id WHERE s.protocol = 'routes'`)))[0]?.lifecycle;
    expect((await f.ingest(f.full('1', -900_000, asMac))).accepted).toBe(true);
    await replayMigration(MIGRATION);
    expect((await publish(f)).published).toBe(true);
    expect(await defaultRoute()).toBe('active');

    const without = f.full('2', -600_000, (report) => {
      asMac(report);
      const routes = report.sections.find((section) => section.kind === 'routes')!;
      if (routes.kind !== 'routes') throw new Error('unreachable');
      routes.rows = routes.rows.filter((row) => row.rowKey !== 'default-route');
      routes.rowCount = routes.rows.length;
    });
    expect((await f.ingest(without)).accepted).toBe(true);
    expect((await f.ingest(confirmation(f, without, '3'))).accepted).toBe(true);
    expect((await publish(f)).published).toBe(true);
    expect(await defaultRoute()).toBe('withdrawn');
  });
});
