import { describe, it, expect } from 'vitest';
import { reconcileTelemetry, requiresMappedSite, resolveTelemetrySite } from './unifiTelemetryService';
import { unifiCollectors, unifiSiteMappings, unifiDeviceTelemetry, unifiClients, discoveredAssets } from '../../db/schema';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { DbExecutor } from './unifiConnectionService';

type WriteRecord = { table: any; values: any; conflict?: any; where?: SQL };
type DeleteRecord = { table: any; where: SQL; returning: boolean };

// A cloud-console collector (real unifi_host_id): unmapped or missing site ids
// still fall back to the collector's own org/site. Tests that exercise the
// fallback path (MAC normalisation, asset linking) use it.
const CLOUD_COLLECTOR = { id: 'c1', orgId: 'org-a', siteId: 'site-a', integrationId: 'int-1', unifiHostId: 'host-1' };

const renderWhere = (where: SQL) => new PgDialect().sqlToQuery(where);

// Build a DbExecutor that returns canned select rows per table and records inserts/updates/deletes.
function scriptedDb(opts: {
  collector: any; mappings: any[]; existingDevices?: any[]; existingClients?: any[];
  assetByMac?: Record<string, any>;
  assetInsertReturn?: { id: string }; // canned return for discoveredAssets insert().returning()
  // canned delete().returning() rows, per table
  deletedDeviceRows?: Array<{ discoveredAssetId: string | null }>;
  deletedClientRows?: Array<{ id: string }>;
}) {
  const writes = { inserts: [] as WriteRecord[], updates: [] as WriteRecord[], deletes: [] as DeleteRecord[], selects: [] as any[] };

  const collectStrings = (value: any, seen = new WeakSet<object>()): string[] => {
    if (typeof value === 'string') return [value];
    if (value === null || value === undefined || typeof value !== 'object') return [];
    if (seen.has(value)) return [];
    seen.add(value);
    if (Array.isArray(value)) return value.flatMap((item) => collectStrings(item, seen));
    return Object.values(value).flatMap((item) => collectStrings(item, seen));
  };

  const selForTable = (t: any, whereArgs: any[] = []) => {
    if (t === unifiCollectors) return opts.collector ? [opts.collector] : [];
    if (t === unifiSiteMappings) return opts.mappings;
    if (t === unifiDeviceTelemetry) return opts.existingDevices ?? [];
    if (t === unifiClients) return opts.existingClients ?? [];
    if (t === discoveredAssets) {
      const strings = collectStrings(whereArgs);
      // Model what Postgres would actually do, so the mock cannot flatter the
      // code. assetByMac keys are the STORED mac_address values, verbatim —
      // including non-canonical ones, which really do exist because several
      // producers write this column and no DB constraint enforces a format.
      // The query only sees a canonicalised stored value when it wraps the
      // column in lower(replace(...)); otherwise the raw stored form is what is
      // compared. Detect which by looking for that SQL fragment in the where
      // clause. Without this, a lookup that dropped the normalisation would
      // still "match" here, because the bound parameter is already canonical.
      const queryCanonicalises = strings.some((s) => s.includes('lower(replace('));
      const canonicalise = (v: string) => v.trim().toLowerCase().replace(/-/g, ':');
      const stored = (key: string) => (queryCanonicalises ? canonicalise(key) : key);
      return Object.entries(opts.assetByMac ?? {}).filter(([key]) => strings.includes(stored(key)))
        .map(([key, asset]) => ({ ...asset, mac: stored(key) }));
    }
    return [];
  };

  function makeChain(ctx: {
    op: 'select' | 'insert' | 'update' | 'delete';
    table?: any;
    whereArgs?: any[];
    insertValues?: any;
    setValues?: any;
    conflict?: any;
    returning?: boolean;
  }) {
    const chain: any = {
      from(table: any) {
        ctx.table = table;
        return chain;
      },
      where(...w: any[]) {
        ctx.whereArgs = w;
        return chain;
      },
      limit(_n: number) {
        return chain;
      },
      values(v: any) {
        ctx.insertValues = v;
        return chain;
      },
      onConflictDoUpdate(conflict: any) {
        ctx.conflict = conflict;
        return chain;
      },
      returning(_col: any) {
        ctx.returning = true;
        return chain;
      },
      set(v: any) {
        ctx.setValues = v;
        return chain;
      },
      then(resolve: (value: any) => void, reject: (reason?: any) => void) {
        try {
          if (ctx.op === 'insert' && ctx.insertValues !== undefined) {
            writes.inserts.push({ table: ctx.table, values: ctx.insertValues, conflict: ctx.conflict });
            if (ctx.table === discoveredAssets && opts.assetInsertReturn) {
              resolve([opts.assetInsertReturn]);
            } else {
              resolve([]);
            }
            return;
          }
          if (ctx.op === 'update' && ctx.setValues !== undefined) {
            writes.updates.push({ table: ctx.table, values: ctx.setValues, where: ctx.whereArgs?.[0] });
            resolve([]);
            return;
          }
          if (ctx.op === 'delete') {
            writes.deletes.push({ table: ctx.table, where: ctx.whereArgs?.[0], returning: !!ctx.returning });
            if (!ctx.returning) resolve([]);
            else if (ctx.table === unifiDeviceTelemetry) resolve(opts.deletedDeviceRows ?? []);
            else if (ctx.table === unifiClients) resolve(opts.deletedClientRows ?? []);
            else resolve([]);
            return;
          }
          writes.selects.push(ctx.table);
          resolve(selForTable(ctx.table, ctx.whereArgs));
        } catch (err) {
          reject(err);
        }
      },
    };
    return chain;
  }

  const db: DbExecutor = {
    select: (_cols?: any) => makeChain({ op: 'select' }),
    insert: (table: any) => makeChain({ op: 'insert', table }),
    update: (table: any) => makeChain({ op: 'update', table }),
    delete: (table: any) => makeChain({ op: 'delete', table }),
    transaction: (fn) => fn(db),
  };

  return { db, writes };
}

describe('reconcileTelemetry', () => {
  it('upserts device + client telemetry and resolves site via mapping', async () => {
    const { db, writes } = scriptedDb({
      // unifiHostId: null = self-hosted; sentinel mapping row carries unifiHostId = collector.id ('c1').
      collector: { id: 'c1', orgId: 'org-fallback', siteId: 'site-fallback', integrationId: 'int-1', unifiHostId: null },
      mappings: [{ unifiSiteId: 's1', siteId: 'site-mapped', orgId: 'org-mapped', unifiHostId: 'c1' }],
      assetByMac: { 'cc:dd': { id: 'asset-1' } },
    });

    const res = await reconcileTelemetry(db, {
      collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true,
      devices: [{ unifiDeviceId: 'd1', unifiSiteId: 's1', mac: 'aa:bb', name: 'AP', uptimeSeconds: 10, cpuPct: 1, memPct: 2, txBytes: 3, rxBytes: 4, numClients: 1, poePorts: [], raw: {} }],
      clients: [{ mac: 'cc:dd', unifiSiteId: 's1', hostname: 'phone', ip: '10.0.0.9', connectedDeviceId: 'd1', uplinkPortIdx: null, isWired: false, ssid: 'wifi', vlan: 10, signalDbm: -50, txBytes: 1, rxBytes: 1, uptimeSeconds: 5, raw: {} }],
    });

    expect(res.devicesUpserted).toBe(1);
    expect(res.clientsUpserted).toBe(1);
    expect(res.devicesStaled).toBe(0);
    expect(res.clientsStaled).toBe(0);

    const deviceInserts = writes.inserts.filter((w) => w.table === unifiDeviceTelemetry);
    expect(deviceInserts).toHaveLength(1);
    expect(deviceInserts[0]!.values.orgId).toBe('org-mapped');
    expect(deviceInserts[0]!.values.siteId).toBe('site-mapped');
    expect(deviceInserts[0]!.values.unifiDeviceId).toBe('d1');
    expect(deviceInserts[0]!.values.isStale).toBe(false);

    const clientInserts = writes.inserts.filter((w) => w.table === unifiClients);
    expect(clientInserts).toHaveLength(1);
    expect(clientInserts[0]!.values.orgId).toBe('org-mapped');
    expect(clientInserts[0]!.values.siteId).toBe('site-mapped');
    expect(clientInserts[0]!.values.mac).toBe('cc:dd');
    expect(clientInserts[0]!.values.discoveredAssetId).toBe('asset-1');
    expect(clientInserts[0]!.values.isStale).toBe(false);

    const assetInserts = writes.inserts.filter((w) => w.table === discoveredAssets);
    expect(assetInserts).toHaveLength(0);
  });

  it('marks devices/clients not seen this poll as stale', async () => {
    const { db, writes } = scriptedDb({
      collector: { id: 'c1', orgId: 'org-a', siteId: 'site-a', integrationId: 'int-1' },
      mappings: [{ unifiSiteId: 's1', siteId: 'site-a', orgId: 'org-a', unifiHostId: 'c1' }],
      existingDevices: [{ id: 'old-dev', unifiDeviceId: 'gone', isStale: false }],
      existingClients: [{ id: 'old-cli', mac: 'ff:ff', isStale: false }],
    });

    const res = await reconcileTelemetry(db, {
      collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true, devices: [], clients: [],
    });

    expect(res.devicesStaled).toBe(1);
    expect(res.clientsStaled).toBe(1);
    expect(res.devicesUpserted).toBe(0);
    expect(res.clientsUpserted).toBe(0);

    const deviceUpdates = writes.updates.filter((u) => u.table === unifiDeviceTelemetry);
    expect(deviceUpdates).toHaveLength(1);
    expect(deviceUpdates[0]!.values.isStale).toBe(true);

    const clientUpdates = writes.updates.filter((u) => u.table === unifiClients);
    expect(clientUpdates).toHaveLength(1);
    expect(clientUpdates[0]!.values.isStale).toBe(true);
  });

  it('does not stale existing rows when markStale=false (partial poll)', async () => {
    const { db, writes } = scriptedDb({
      collector: { id: 'c1', orgId: 'org-a', siteId: 'site-a', integrationId: 'int-1' },
      mappings: [{ unifiSiteId: 's1', siteId: 'site-a', orgId: 'org-a', unifiHostId: 'c1' }],
      existingDevices: [{ id: 'old-dev', unifiDeviceId: 'gone', isStale: false }],
      existingClients: [{ id: 'old-cli', mac: 'ff:ff', isStale: false }],
    });

    const res = await reconcileTelemetry(db, {
      collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true, devices: [], clients: [],
    }, { markStale: false });

    expect(res.devicesStaled).toBe(0);
    expect(res.clientsStaled).toBe(0);
    expect(writes.updates).toHaveLength(0);
  });

  it('coalesces a null raw to {} so the NOT NULL jsonb column never sees null', async () => {
    const { db, writes } = scriptedDb({
      collector: { id: 'c1', orgId: 'org-a', siteId: 'site-a', integrationId: 'int-1' },
      mappings: [{ unifiSiteId: 's1', siteId: 'site-a', orgId: 'org-a', unifiHostId: 'c1' }],
    });

    // The agent's rawOf returns JSON null on a decode failure/overflow; the wire
    // schema (z.unknown()) lets it through, but raw is jsonb NOT NULL.
    await reconcileTelemetry(db, {
      collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true,
      devices: [{ unifiDeviceId: 'd1', unifiSiteId: 's1', mac: 'aa:bb', name: 'AP', raw: null }],
      clients: [{ mac: 'cc:dd', unifiSiteId: 's1', raw: null }],
    });

    const deviceInsert = writes.inserts.find((w) => w.table === unifiDeviceTelemetry);
    expect(deviceInsert?.values.raw).toEqual({});
    expect(deviceInsert?.values.raw).not.toBeNull();
    const clientInsert = writes.inserts.find((w) => w.table === unifiClients);
    expect(clientInsert?.values.raw).toEqual({});
    expect(clientInsert?.values.raw).not.toBeNull();
  });

  it('normalizes client MAC (uppercase/hyphen) for asset linking and storage', async () => {
    const { db, writes } = scriptedDb({
      collector: { id: 'c1', orgId: 'org-a', siteId: 'site-a', integrationId: 'int-1' },
      mappings: [{ unifiSiteId: 's1', siteId: 'site-a', orgId: 'org-a', unifiHostId: 'c1' }],
      assetByMac: { 'aa:bb:cc:dd:ee:ff': { id: 'asset-9' } },
    });

    const res = await reconcileTelemetry(db, {
      collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true,
      devices: [],
      clients: [{ mac: 'AA-BB-CC-DD-EE-FF', unifiSiteId: 's1', hostname: 'h', ip: null, connectedDeviceId: null, uplinkPortIdx: null, isWired: true, ssid: null, vlan: null, signalDbm: null, txBytes: null, rxBytes: null, uptimeSeconds: null, raw: {} }],
    });

    expect(res.clientsUpserted).toBe(1);
    const clientInserts = writes.inserts.filter((w) => w.table === unifiClients);
    expect(clientInserts).toHaveLength(1);
    // Stored canonical (lowercase, colon-separated) and linked despite the source casing.
    expect(clientInserts[0]!.values.mac).toBe('aa:bb:cc:dd:ee:ff');
    expect(clientInserts[0]!.values.discoveredAssetId).toBe('asset-9');
  });

  it('looks assets up once per organization, however many clients, and not at all without clients', async () => {
    const lookups = async (clients: Array<{ mac: string; unifiSiteId: string; raw: unknown }>) => {
      const { db, writes } = scriptedDb({
        collector: { id: 'c1', orgId: 'org-a', siteId: 'site-a', integrationId: 'int-1', unifiHostId: null },
        mappings: [
          { unifiSiteId: 's1', siteId: 'site-a', orgId: 'org-a', unifiHostId: 'c1' },
          { unifiSiteId: 's2', siteId: 'site-a2', orgId: 'org-a', unifiHostId: 'c1' },
          { unifiSiteId: 's3', siteId: 'site-b', orgId: 'org-b', unifiHostId: 'c1' },
        ],
      });
      const res = await reconcileTelemetry(db, { collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true, devices: [], clients });
      expect(res.clientsUpserted).toBe(clients.length);
      return writes.selects.filter((t) => t === discoveredAssets).length;
    };
    const many = (unifiSiteId: string) => Array.from({ length: 50 }, (_, i) => ({ mac: `02:00:00:00:00:${i + 10}`, unifiSiteId, raw: {} }));

    expect(await lookups([])).toBe(0);
    expect(await lookups(many('s1'))).toBe(1);
    expect(await lookups([...many('s1'), ...many('s2'), ...many('s3')])).toBe(2);
  });

  // #5087: until the agent's camelCase decode fix, devices always arrived with an
  // EMPTY mac, so this branch never ran in production and its missing normalization
  // was invisible. The client path normalizes both sides; the device path compared
  // raw strings, so a controller reporting uppercase/hyphenated MACs would silently
  // fail to link (and would write a non-canonical mac into discovered_assets).
  it('normalizes device MAC (uppercase/hyphen) for asset linking and storage', async () => {
    const { db, writes } = scriptedDb({
      collector: CLOUD_COLLECTOR,
      mappings: [],
      assetByMac: { 'aa:bb:cc:dd:ee:ff': { id: 'asset-9' } },
    });

    await reconcileTelemetry(db, {
      collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true,
      devices: [{ unifiDeviceId: 'd1', mac: 'AA-BB-CC-DD-EE-FF', name: 'sw1', raw: { ipAddress: '10.0.0.5' } }],
      clients: [],
    });

    // Linked to the EXISTING asset rather than creating a duplicate one.
    const deviceInserts = writes.inserts.filter((w) => w.table === unifiDeviceTelemetry);
    expect(deviceInserts).toHaveLength(1);
    expect(deviceInserts[0]!.values.discoveredAssetId).toBe('asset-9');
    expect(writes.inserts.filter((w) => w.table === discoveredAssets)).toHaveLength(0);

    // Stored canonical (lowercase, colon-separated), matching the client path.
    expect(deviceInserts[0]!.values.mac).toBe('aa:bb:cc:dd:ee:ff');
    expect(deviceInserts[0]!.conflict.set.mac).toBe('aa:bb:cc:dd:ee:ff');

    // The enrich write must not poison discovered_assets.mac_address with the
    // non-canonical source form.
    const assetUpdate = writes.updates.find((w) => w.table === discoveredAssets);
    expect(assetUpdate?.values.macAddress).toBe('aa:bb:cc:dd:ee:ff');
  });

  // Guards the SQL half of the fix: canonicalAssetMac. The test above only proves
  // the incoming mac is canonicalised in JS — the bound parameter is already
  // lowercase there, so a lookup comparing the STORED column raw would still
  // match. Here the stored row is the non-canonical side, which only matches if
  // the query itself normalises the column.
  it('links a device when the STORED discovered_assets mac is non-canonical', async () => {
    const { db, writes } = scriptedDb({
      collector: CLOUD_COLLECTOR,
      mappings: [],
      assetByMac: { 'AA-BB-CC-DD-EE-FF': { id: 'asset-legacy' } },
    });

    await reconcileTelemetry(db, {
      collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true,
      devices: [{ unifiDeviceId: 'd1', mac: 'aa:bb:cc:dd:ee:ff', name: 'sw1', raw: { ipAddress: '10.0.0.5' } }],
      clients: [],
    });

    const deviceInserts = writes.inserts.filter((w) => w.table === unifiDeviceTelemetry);
    expect(deviceInserts[0]!.values.discoveredAssetId).toBe('asset-legacy');
    // A missed match would have created a duplicate asset row for the same host.
    expect(writes.inserts.filter((w) => w.table === discoveredAssets)).toHaveLength(0);
  });

  // A device may legitimately report no mac; it must not degrade into '' (which
  // would match a blank-mac row) and must not break the ip fallback.
  it('handles a device with no mac without writing an empty-string mac', async () => {
    const { db, writes } = scriptedDb({
      collector: CLOUD_COLLECTOR,
      mappings: [],
      assetInsertReturn: { id: 'asset-new-2' },
    });

    await reconcileTelemetry(db, {
      collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true,
      devices: [{ unifiDeviceId: 'd1', mac: '   ', name: 'sw1', raw: { ipAddress: '10.0.0.7' } }],
      clients: [],
    });

    const deviceInserts = writes.inserts.filter((w) => w.table === unifiDeviceTelemetry);
    expect(deviceInserts[0]!.values.mac).toBeNull();
    // Still linked via the ip fallback.
    expect(deviceInserts[0]!.values.discoveredAssetId).toBe('asset-new-2');
    const assetInsert = writes.inserts.find((w) => w.table === discoveredAssets);
    expect(assetInsert?.values.macAddress).toBeUndefined();
  });

  // #5213 — discovered_assets.source and the now-PARTIAL (org_id, ip_address)
  // unique index.
  it('stamps source=unifi on the insert side and repeats the partial-index predicate', async () => {
    const { db, writes } = scriptedDb({
      collector: CLOUD_COLLECTOR,
      mappings: [],
      assetInsertReturn: { id: 'asset-new-3' },
    });

    await reconcileTelemetry(db, {
      collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true,
      devices: [{ unifiDeviceId: 'd1', mac: 'ab:cd', name: 'sw1', raw: { ipAddress: '10.0.0.8' } }],
      clients: [],
    });

    const assetInsert = writes.inserts.find((w) => w.table === discoveredAssets)!;
    expect(assetInsert.values.source).toBe('unifi');
    // Insert side only — the conflict branch must never relabel an existing
    // (possibly manual) row.
    expect(assetInsert.conflict?.set).not.toHaveProperty('source');
    // Without targetWhere, Postgres cannot infer the partial unique index and
    // the upsert fails at runtime with 42P10. Assert the PREDICATE, not just
    // the key: `targetWhere: sql`true`` would satisfy a key-presence check and
    // still 42P10 against a real server.
    expect(Object.keys(assetInsert.conflict ?? {})).toContain('targetWhere');
    const predicate = new PgDialect().sqlToQuery(assetInsert.conflict.targetWhere).sql;
    expect(predicate).toMatch(/"ip_address"\s+is not null/i);
  });

  // Metrics the agent could not collect arrive absent from the body. They must
  // persist as NULL, not undefined — the UPDATE path especially, where drizzle
  // drops undefined keys from SET and would otherwise preserve a stale 0 written
  // by an older agent that still sent zeros.
  it('persists uncollected device metrics as null on both insert and update', async () => {
    const { db, writes } = scriptedDb({
      collector: CLOUD_COLLECTOR,
      mappings: [],
    });

    await reconcileTelemetry(db, {
      collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true,
      devices: [{ unifiDeviceId: 'd1', mac: 'aa:bb:cc:dd:ee:ff', name: 'sw1', raw: {} }],
      clients: [],
    });

    const insert = writes.inserts.find((w) => w.table === unifiDeviceTelemetry)!;
    for (const key of ['uptimeSeconds', 'cpuPct', 'memPct', 'txBytes', 'rxBytes', 'numClients'] as const) {
      expect(insert.values[key], `${key} on insert`).toBeNull();
      expect(insert.conflict.set[key], `${key} on conflict update`).toBeNull();
    }
  });

  // #7271: the agent reads PoE from a device-detail window that rotates across
  // polls, so a device without poePorts was not visited this poll. Under that
  // window its stored PoE is kept; without it (older agent, topology off) the
  // legacy "absent = null" rule holds.
  describe('poePorts', () => {
    const ports = [{ port_idx: 3, up: true, link_speed_mbps: 100, poe_standard: '802.3bt', poe_type: 4, poe_enabled: true, poe_state: 'UP' }];
    const run = async (device: Record<string, unknown>, poeDetailWindow?: boolean) => {
      const { db, writes } = scriptedDb({ collector: CLOUD_COLLECTOR, mappings: [] });
      await reconcileTelemetry(db, {
        collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true,
        devices: [{ unifiDeviceId: 'd1', mac: 'aa:bb:cc:dd:ee:ff', name: 'sw1', raw: {}, ...device }],
        clients: [], ...(poeDetailWindow === undefined ? {} : { poeDetailWindow }),
      });
      return writes.inserts.find((w) => w.table === unifiDeviceTelemetry)!;
    };

    const polledAt = new Date('2026-06-29T00:00:00Z');

    it('writes the reported ports and stamps poeObservedAt with the poll time', async () => {
      const insert = await run({ poePorts: ports }, true);
      expect(insert.values.poePorts).toEqual(ports);
      expect(insert.conflict.set.poePorts).toEqual(ports);
      expect(insert.values.poeObservedAt).toEqual(polledAt);
      expect(insert.conflict.set.poeObservedAt).toEqual(polledAt);
    });

    it('writes an observed empty list (device read, no PoE port)', async () => {
      const insert = await run({ poePorts: [] }, true);
      expect(insert.values.poePorts).toEqual([]);
      expect(insert.conflict.set.poePorts).toEqual([]);
      expect(insert.conflict.set.poeObservedAt).toEqual(polledAt);
    });

    it('keeps the stored ports and their poeObservedAt when the device was not read this poll', async () => {
      const insert = await run({}, true);
      expect(insert.values.poePorts).toBeNull();
      expect(insert.values.poeObservedAt).toBeNull();
      expect(insert.conflict.set).not.toHaveProperty('poePorts');
      expect(insert.conflict.set).not.toHaveProperty('poeObservedAt');
    });

    it('nulls absent ports and poeObservedAt when the poll had no detail window', async () => {
      for (const flag of [false, undefined]) {
        const insert = await run({}, flag);
        expect(insert.values.poePorts).toBeNull();
        expect(insert.conflict.set.poePorts).toBeNull();
        expect(insert.values.poeObservedAt).toBeNull();
        expect(insert.conflict.set.poeObservedAt).toBeNull();
      }
    });
  });

  it('reconciles device ip+mac into discovered_assets and stamps discoveredAssetId on the telemetry row', async () => {
    const { db, writes } = scriptedDb({
      collector: CLOUD_COLLECTOR,
      mappings: [],
      assetInsertReturn: { id: 'asset-new-1' },
    });

    await reconcileTelemetry(db, {
      collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true,
      devices: [{ unifiDeviceId: 'd1', mac: 'AA:BB:CC:00:11:22', raw: { ipAddress: '10.0.0.5', name: 'sw1' } }],
      clients: [],
    });

    const assetInserts = writes.inserts.filter((w) => w.table === discoveredAssets);
    expect(assetInserts).toHaveLength(1);
    expect(assetInserts[0]!.values.orgId).toBe('org-a');
    expect(assetInserts[0]!.values.ipAddress).toBe('10.0.0.5');
    expect(assetInserts[0]!.values.manufacturer).toBe('Ubiquiti');

    const deviceInserts = writes.inserts.filter((w) => w.table === unifiDeviceTelemetry);
    expect(deviceInserts).toHaveLength(1);
    expect(deviceInserts[0]!.values.discoveredAssetId).toBe('asset-new-1');
    expect(deviceInserts[0]!.conflict.set.discoveredAssetId).toBe('asset-new-1');
  });

  it('REGRESSION: per-controller isolation — identical local site id on two self-hosted controllers routes to the correct org', async () => {
    // Pre-fix: siteByUnifi.set("default", …) is called for BOTH mapping rows; last-write-wins
    // picks collA's row (it is last in iteration order), so collB's device is mis-routed to org-A.
    // Post-fix: the filter `m.unifiHostId === hostKey` limits the map to collB's own row only.
    //
    // Mapping rows ordered [B first, A last] so that without the host-axis filter the last write
    // (A) wins — proving the test is RED on pre-fix code.
    const { db, writes } = scriptedDb({
      collector: { id: 'collB', orgId: 'org-Bhome', siteId: 'site-Bhome', integrationId: 'int-1', unifiHostId: null },
      mappings: [
        { unifiHostId: 'collB', unifiSiteId: 'default', orgId: 'org-B', siteId: 'site-B' },
        { unifiHostId: 'collA', unifiSiteId: 'default', orgId: 'org-A', siteId: 'site-A' },
      ],
    });

    await reconcileTelemetry(db, {
      collectorId: 'collB', polledAt: '2026-06-30T00:00:00Z', firmwareOk: true,
      devices: [{ unifiDeviceId: 'dev-1', unifiSiteId: 'default', raw: {} }],
      clients: [],
    });

    const deviceInserts = writes.inserts.filter((w) => w.table === unifiDeviceTelemetry);
    expect(deviceInserts).toHaveLength(1);
    // Must resolve to collB's org/site, NOT collA's — cross-tenant mis-routing would write org-A here.
    expect(deviceInserts[0]!.values.orgId).toBe('org-B');
    expect(deviceInserts[0]!.values.siteId).toBe('site-B');
  });

  it('skips asset creation and leaves discoveredAssetId null when device raw has no ip', async () => {
    const { db, writes } = scriptedDb({
      collector: CLOUD_COLLECTOR,
      mappings: [],
    });

    await reconcileTelemetry(db, {
      collectorId: 'c1', polledAt: '2026-06-29T00:00:00Z', firmwareOk: true,
      devices: [{ unifiDeviceId: 'd1', mac: 'AA:BB:CC:00:11:22', raw: { name: 'sw1' } }],
      clients: [],
    });

    const assetInserts = writes.inserts.filter((w) => w.table === discoveredAssets);
    expect(assetInserts).toHaveLength(0);

    const deviceInserts = writes.inserts.filter((w) => w.table === unifiDeviceTelemetry);
    expect(deviceInserts).toHaveLength(1);
    expect(deviceInserts[0]!.values.discoveredAssetId).toBeNull();
  });
});

// W04 (#11504, refs #10358): a self-hosted controller's unmapped sites are
// discovery-only. Their records file no inventory in any org, and rows the
// controller reports under an unmapped site are removed.
describe('site resolution: self-hosted collectors are mapped-only', () => {
  const siteByUnifi = new Map([['s1', { orgId: 'org-b', siteId: 'site-b' }]]);
  const collector = { orgId: 'org-collector', siteId: 'site-collector' };

  it('requiresMappedSite is true only for a self-hosted collector (no unifi_host_id)', () => {
    expect(requiresMappedSite({ unifiHostId: null })).toBe(true);
    // Same `??` semantics as the mapping host key: a missing host id is self-hosted.
    expect(requiresMappedSite({ unifiHostId: undefined as unknown as null })).toBe(true);
    expect(requiresMappedSite({ unifiHostId: 'host-1' })).toBe(false);
  });

  it.each([
    // [unifiSiteId, mappedOnly, expected]
    ['s1', true, { kind: 'mapped', orgId: 'org-b', siteId: 'site-b' }],
    ['s1', false, { kind: 'mapped', orgId: 'org-b', siteId: 'site-b' }],
    ['s2', true, { kind: 'skip', reason: 'unmapped_site', unifiSiteId: 's2' }],
    [null, true, { kind: 'skip', reason: 'no_site_id', unifiSiteId: null }],
    [undefined, true, { kind: 'skip', reason: 'no_site_id', unifiSiteId: null }],
    ['', true, { kind: 'skip', reason: 'no_site_id', unifiSiteId: null }],
    ['s2', false, { kind: 'fallback', orgId: 'org-collector', siteId: 'site-collector' }],
    [null, false, { kind: 'fallback', orgId: 'org-collector', siteId: 'site-collector' }],
  ] as const)('resolveTelemetrySite(%j, mappedOnly=%j)', (unifiSiteId, mappedOnly, expected) => {
    expect(resolveTelemetrySite(unifiSiteId, siteByUnifi, collector, mappedOnly)).toEqual(expected);
  });
});

describe('reconcileTelemetry: discovery-only unmapped self-hosted sites', () => {
  // Self-hosted: unifi_host_id NULL, mapping rows carry the sentinel unifi_host_id = collector.id.
  const SELF_HOSTED = { id: 'c1', orgId: 'org-collector', siteId: 'site-collector', integrationId: 'int-1', unifiHostId: null };
  const MAPPINGS = [
    { unifiHostId: 'c1', unifiSiteId: 's1', orgId: 'org-b', siteId: 'site-b' },
    { unifiHostId: 'c1', unifiSiteId: 's3', orgId: 'org-c', siteId: 'site-c' },
  ];
  const polled = { collectorId: 'c1', polledAt: '2026-11-08T00:00:00Z', firmwareOk: true };

  it('self-hosted: unmapped site → skip, no asset link', async () => {
    const { db, writes } = scriptedDb({ collector: SELF_HOSTED, mappings: MAPPINGS, assetInsertReturn: { id: 'asset-x' } });

    const res = await reconcileTelemetry(db, {
      ...polled,
      devices: [{ unifiDeviceId: 'd2', unifiSiteId: 's2', mac: 'aa:aa:aa:aa:aa:02', name: 'ap', raw: { ipAddress: '10.0.0.2' } }],
      clients: [{ mac: 'BB-BB-BB-BB-BB-02', unifiSiteId: 's2', hostname: 'laptop', raw: {} }],
    });

    expect(writes.inserts.filter((w) => w.table === unifiDeviceTelemetry)).toHaveLength(0);
    expect(writes.inserts.filter((w) => w.table === unifiClients)).toHaveLength(0);
    // No linkTelemetryDeviceToAsset and no client enrich lookup: discovered_assets is never touched.
    expect(writes.inserts.filter((w) => w.table === discoveredAssets)).toHaveLength(0);
    expect(writes.updates.filter((w) => w.table === discoveredAssets)).toHaveLength(0);
    expect(writes.selects.filter((t) => t === discoveredAssets)).toHaveLength(0);
    expect(res).toMatchObject({
      devicesUpserted: 0, clientsUpserted: 0, devicesSkippedUnmapped: 1, clientsSkippedUnmapped: 1,
      devicesSkippedNoSiteId: 0, clientsSkippedNoSiteId: 0, unmappedSiteIds: ['s2'],
    });
  });

  it('self-hosted: no site id → skip, no delete, counted', async () => {
    const { db, writes } = scriptedDb({
      collector: SELF_HOSTED, mappings: MAPPINGS,
      existingDevices: [{ id: 'row-d9', unifiDeviceId: 'd9' }],
      existingClients: [{ id: 'row-c9', mac: 'cc:cc:cc:cc:cc:09', localSiteId: '' }],
    });

    // An older agent that sends no unifiSiteId must never erase inventory.
    const res = await reconcileTelemetry(db, {
      ...polled,
      devices: [{ unifiDeviceId: 'd9', name: 'sw', raw: { ipAddress: '10.0.0.9' } }],
      clients: [{ mac: 'cc:cc:cc:cc:cc:09', unifiSiteId: null, raw: {} }],
    });

    expect(writes.deletes).toHaveLength(0);
    expect(writes.inserts.filter((w) => w.table === unifiDeviceTelemetry || w.table === unifiClients)).toHaveLength(0);
    // Counted under its own reason ("upgrade the agent"), not as an unmapped site ("map it").
    expect(res).toMatchObject({
      devicesSkippedNoSiteId: 1, clientsSkippedNoSiteId: 1, devicesSkippedUnmapped: 0, clientsSkippedUnmapped: 0,
      devicesRemovedUnmapped: 0, clientsRemovedUnmapped: 0, unmappedSiteIds: [],
    });
    // Not refreshed, so a full poll stales (never deletes) the existing rows.
    expect(res).toMatchObject({ devicesStaled: 1, clientsStaled: 1 });
    expect(writes.updates.filter((u) => u.table === unifiDeviceTelemetry || u.table === unifiClients)
      .every((u) => u.values.isStale === true)).toBe(true);
  });

  it('a device id reported under both a mapped and an unmapped site keeps its row', async () => {
    const { db, writes } = scriptedDb({ collector: SELF_HOSTED, mappings: MAPPINGS });

    const res = await reconcileTelemetry(db, {
      ...polled,
      devices: [{ unifiDeviceId: 'd1', unifiSiteId: 's1', raw: {} }, { unifiDeviceId: 'd1', unifiSiteId: 's2', raw: {} }],
      clients: [],
    });

    expect(writes.inserts.filter((w) => w.table === unifiDeviceTelemetry)).toHaveLength(1);
    expect(writes.deletes.filter((d) => d.table === unifiDeviceTelemetry)).toHaveLength(0);
    expect(res).toMatchObject({ devicesUpserted: 1, devicesSkippedUnmapped: 1, devicesRemovedUnmapped: 0 });
  });

  it('cloud: unmapped site → collector fallback (unchanged)', async () => {
    const { db, writes } = scriptedDb({
      collector: { ...SELF_HOSTED, unifiHostId: 'host-1' },
      mappings: [{ unifiHostId: 'host-1', unifiSiteId: 's1', orgId: 'org-b', siteId: 'site-b' }],
    });

    const res = await reconcileTelemetry(db, {
      ...polled,
      devices: [{ unifiDeviceId: 'd2', unifiSiteId: 's2', name: 'ap', raw: {} }],
      clients: [{ mac: 'bb:bb:bb:bb:bb:02', unifiSiteId: 's2', raw: {} }],
    });

    const device = writes.inserts.find((w) => w.table === unifiDeviceTelemetry)!;
    expect(device.values).toMatchObject({ orgId: 'org-collector', siteId: 'site-collector' });
    const client = writes.inserts.find((w) => w.table === unifiClients)!;
    expect(client.values).toMatchObject({ orgId: 'org-collector', siteId: 'site-collector', localSiteId: 's2' });
    expect(writes.deletes.filter((d) => d.table === unifiDeviceTelemetry)).toHaveLength(0);
    expect(res).toMatchObject({
      devicesUpserted: 1, clientsUpserted: 1, devicesSkippedUnmapped: 0, clientsSkippedUnmapped: 0,
      devicesRemovedUnmapped: 0, clientsRemovedUnmapped: 0,
    });
  });

  it('cloud: a client with no site id falls back with local_site_id \'\', and keeps its \'\' row when also seen under a site', async () => {
    const { db, writes } = scriptedDb({
      collector: { ...SELF_HOSTED, unifiHostId: 'host-1' },
      mappings: [{ unifiHostId: 'host-1', unifiSiteId: 's1', orgId: 'org-b', siteId: 'site-b' }],
    });

    await reconcileTelemetry(db, {
      ...polled, devices: [],
      clients: [
        { mac: 'ff:ff:ff:ff:ff:01', unifiSiteId: 's1', raw: {} },
        { mac: 'ff:ff:ff:ff:ff:01', unifiSiteId: null, raw: {} }, // same MAC, no site id
        { mac: 'ff:ff:ff:ff:ff:02', unifiSiteId: 's1', raw: {} },
      ],
    });

    const noSite = writes.inserts.filter((w) => w.table === unifiClients && w.values.localSiteId === '');
    expect(noSite).toHaveLength(1);
    expect(noSite[0]!.values).toMatchObject({ mac: 'ff:ff:ff:ff:ff:01', orgId: 'org-collector', siteId: 'site-collector' });
    // The legacy cleanup covers only ...:02; ...:01's '' row was upserted this poll.
    const legacy = writes.deletes.filter((d) => d.table === unifiClients);
    expect(legacy).toHaveLength(1);
    const q = renderWhere(legacy[0]!.where);
    expect(q.params).toEqual(expect.arrayContaining([['ff:ff:ff:ff:ff:02']]));
    expect(q.params).not.toEqual(expect.arrayContaining([expect.arrayContaining(['ff:ff:ff:ff:ff:01'])]));
  });

  it('partial poll still removes rows reported under an unmapped site', async () => {
    const { db, writes } = scriptedDb({
      collector: SELF_HOSTED, mappings: MAPPINGS,
      deletedDeviceRows: [{ discoveredAssetId: 'asset-in-collector-org' }],
      deletedClientRows: [{ id: 'cli-row-1' }],
    });

    const res = await reconcileTelemetry(db, {
      ...polled,
      devices: [{ unifiDeviceId: 'd2', unifiSiteId: 's2', raw: {} }],
      clients: [{ mac: 'BB:BB:BB:BB:BB:02', unifiSiteId: 's2', raw: {} }],
    }, { markStale: false });

    const deviceDelete = writes.deletes.find((d) => d.table === unifiDeviceTelemetry)!;
    expect(deviceDelete.returning).toBe(true);
    const dq = renderWhere(deviceDelete.where);
    expect(dq.sql).toMatch(/"collector_id" = \$\d/);
    expect(dq.sql).toMatch(/"unifi_device_id" = ANY\(\$\d::text\[\]\)/);
    expect(dq.params).toEqual(expect.arrayContaining(['c1', ['d2']]));

    const clientDeletes = writes.deletes.filter((d) => d.table === unifiClients);
    expect(clientDeletes).toHaveLength(1);
    const cq = renderWhere(clientDeletes[0]!.where);
    expect(cq.sql).toMatch(/"mac" = ANY\(\$\d::text\[\]\)/);
    expect(cq.sql).toMatch(/"local_site_id" = ANY\(\$\d::text\[\]\)/);
    // The unmapped site id AND '' (a legacy row for that mac is equally wrongly attributed).
    expect(cq.params).toEqual(expect.arrayContaining(['c1', ['bb:bb:bb:bb:bb:02'], ['s2', '']]));

    expect(writes.updates).toHaveLength(0); // still no stale pass on a partial poll
    expect(res).toMatchObject({
      devicesRemovedUnmapped: 1, clientsRemovedUnmapped: 1, removedDiscoveredAssetIds: ['asset-in-collector-org'],
    });
  });

  it('client conflict target is collector+local site+mac', async () => {
    const { db, writes } = scriptedDb({ collector: SELF_HOSTED, mappings: MAPPINGS });

    await reconcileTelemetry(db, {
      ...polled, devices: [],
      clients: [{ mac: 'dd:dd:dd:dd:dd:01', unifiSiteId: 's1', hostname: 'pc', raw: {} }],
    });

    const insert = writes.inserts.find((w) => w.table === unifiClients)!;
    expect(insert.values).toMatchObject({ collectorId: 'c1', localSiteId: 's1', mac: 'dd:dd:dd:dd:dd:01', orgId: 'org-b', siteId: 'site-b' });
    expect(insert.conflict.target).toEqual([unifiClients.collectorId, unifiClients.localSiteId, unifiClients.mac]);
    // A site re-mapped to another org moves the row: org/site stay in the SET.
    expect(insert.conflict.set).toMatchObject({ orgId: 'org-b', siteId: 'site-b' });

    // The legacy (collector, '', mac) row for a MAC now upserted under a real site is removed.
    const legacy = writes.deletes.filter((d) => d.table === unifiClients);
    expect(legacy).toHaveLength(1);
    const q = renderWhere(legacy[0]!.where);
    expect(q.sql).toMatch(/"local_site_id" = \$\d/);
    expect(q.params).toEqual(expect.arrayContaining(['c1', '', ['dd:dd:dd:dd:dd:01']]));
  });

  it('the same MAC at two mapped sites is two rows in two orgs, and the stale pass keys on site+mac', async () => {
    const { db, writes } = scriptedDb({
      collector: SELF_HOSTED, mappings: MAPPINGS,
      existingClients: [
        { id: 'row-s1', mac: 'ee:ee:ee:ee:ee:01', localSiteId: 's1' },
        { id: 'row-s3', mac: 'ee:ee:ee:ee:ee:01', localSiteId: 's3' },
      ],
    });

    // Only s1 reports the MAC this poll, so only the s3 row is stale.
    const res = await reconcileTelemetry(db, {
      ...polled, devices: [],
      clients: [{ mac: 'ee:ee:ee:ee:ee:01', unifiSiteId: 's1', raw: {} }],
    });

    expect(res.clientsStaled).toBe(1);
    const staled = writes.updates.filter((u) => u.table === unifiClients);
    expect(staled).toHaveLength(1);
    expect(staled[0]!.values.isStale).toBe(true);
    expect(renderWhere(staled[0]!.where!).params).toEqual(['row-s3']);
  });
});
