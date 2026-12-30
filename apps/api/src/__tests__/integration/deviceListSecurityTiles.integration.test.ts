/**
 * The Encryption, Firewall, Password policy and Antivirus pages' tiles
 * (feature #13852) against real Postgres as `breeze_app`, through the real auth
 * middleware and request RLS context: each page reads its tiles from
 * `POST /devices/query/counts` with its list's own query (the `securityStatus`
 * projection, class agent, the switcher's scope) and the condition of each
 * quick filter, so each tile equals the list's total under that quick filter.
 *
 * The fleet holds, per page, a device in each state, two devices with no
 * report row (one online, one offline), a decommissioned and a Quick Support
 * device that report everything, and devices of another organization and of
 * another partner. A device with no report row is counted by "Not reported"
 * only: never as unencrypted, non-compliant, disabled, unprotected, offline or
 * any provider. Another organization's devices are never counted.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListSecurityTiles.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';
import { describe, expect, it } from 'vitest';
import { securityStatus } from '../../db/schema';
import { providerCatalog } from '../../routes/security/schemas';
import { insertDevices, listQuery, orgCaller, partnerCaller, seedTwoPartners, type Caller, type TwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Condition = { field: string; operator: string; value: unknown };
const is = (field: string, value: unknown): Condition => ({ field: `securityStatus.${field}`, operator: 'equals', value });
const where = (...conditions: Condition[]) => ({ operator: 'AND', conditions });

// What each page sends (apps/web/src/components/security/securityTiles.ts):
// its list's include, class agent, and the condition of each tile's quick filter.
const include = [{ name: 'securityStatus', args: {} }];
const NOT_REPORTED = is('reported', false);
const PAGES: Record<string, Record<string, Condition | null>> = {
  encryption: {
    encrypted: is('encryptionStatus', 'encrypted'),
    partial: is('encryptionStatus', 'partial'),
    unencrypted: is('encryptionStatus', 'unencrypted'),
    stateUnknown: is('encryptionStatus', 'unknown'),
    notReported: NOT_REPORTED,
    bitlocker: is('encryptionMethod', 'bitlocker'),
    filevault: is('encryptionMethod', 'filevault'),
    luks: is('encryptionMethod', 'luks'),
    unknown: is('encryptionMethod', 'unknown'),
  },
  firewall: { total: null, enabled: is('firewallEnabled', true), disabled: is('firewallEnabled', false), notReported: NOT_REPORTED },
  passwordPolicy: {
    total: null,
    compliant: is('passwordPolicyCompliant', true),
    nonCompliant: is('passwordPolicyCompliant', false),
    unknown: { field: 'securityStatus.passwordPolicyCompliant', operator: 'isNull', value: '' },
    notReported: NOT_REPORTED,
  },
  antivirus: {
    total: null,
    protected: is('antivirusStatus', 'protected'),
    unprotected: is('antivirusStatus', 'unprotected'),
    unknown: is('antivirusStatus', 'unknown'),
    notReported: NOT_REPORTED,
  },
};
const PROVIDER_IDS = Object.keys(providerCatalog);
/** The provider breakdown: every provider id, at most 8 counts a request, keyed by position (a key takes no `_`). */
const PROVIDER_PAGES: Array<Record<string, Condition>> = [];
for (let i = 0; i < PROVIDER_IDS.length; i += 8) {
  PROVIDER_PAGES.push(Object.fromEntries(PROVIDER_IDS.slice(i, i + 8).map((id, j) => [`provider${i + j}`, is('provider', id)])));
}
const providerOf = (key: string) => PROVIDER_IDS[Number(key.slice('provider'.length))]!;

const pageQuery = (orgId?: string) => listQuery({ scope: orgId ? { orgIds: [orgId] } : {}, include, pageSize: 25 });

async function counts(caller: Caller, conditions: Record<string, Condition | null>, orgId?: string): Promise<Record<string, number>> {
  const entries = Object.entries(conditions).map(([key, condition]) => (condition ? { key, filter: where(condition) } : { key }));
  const out: Record<string, number> = {};
  // At most 8 counts a request: a page with more tiles sends several, as `securityTilesRequests` does.
  for (let i = 0; i < entries.length; i += 8) {
    const res = await caller.post({ query: pageQuery(orgId), counts: entries.slice(i, i + 8) }, '/query/counts');
    if (res.status !== 200) throw new Error(`counts: ${res.status} ${await res.text()}`);
    Object.assign(out, (await res.json() as { counts: Record<string, number> }).counts);
  }
  return out;
}

/** The list the page shows under one quick filter (none: the whole list). */
async function listed(caller: Caller, orgId: string | undefined, condition: Condition | Condition[] | null): Promise<{ ids: string[]; total: number }> {
  const conditions = condition === null ? [] : Array.isArray(condition) ? condition : [condition];
  const res = await caller.post({ ...pageQuery(orgId), pageSize: 200, ...(conditions.length ? { filter: where(...conditions) } : {}) });
  if (res.status !== 200) throw new Error(`list: ${res.status} ${await res.text()}`);
  const body = await res.json() as { data: Array<{ id: string }>; pagination: { total: number } };
  return { ids: body.data.map((row) => row.id).sort(), total: body.pagination.total };
}

type Report = Omit<typeof securityStatus.$inferInsert, 'deviceId' | 'orgId'>;
const report = (deviceId: string, orgId: string, r: Report) => getTestDb().insert(securityStatus).values({ ...r, deviceId, orgId });

const COMPLIANT = { checks: [{ key: 'a', pass: true }] };
const HEALTHY: Report = {
  provider: 'windows_defender', realTimeProtection: true, firewallEnabled: true, threatCount: 0, encryptionStatus: 'encrypted',
  encryptionDetails: { source: 'bitlocker' }, passwordPolicySummary: COMPLIANT,
};
const UNPROTECTED: Report = {
  provider: 'other', realTimeProtection: false, firewallEnabled: false, threatCount: 4, encryptionStatus: 'unencrypted',
  passwordPolicySummary: { minLength: 8 },
};

async function seedFleet(f: TwoPartners) {
  const a = (hostname: string, osType: 'windows' | 'macos' | 'linux', extra: Record<string, unknown> = {}) =>
    ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: `tile-${hostname}`, osType, ...extra });
  const [bitlocker, partial, unencrypted, filevaultOffline, noDetail, unread, unreportedOnline, unreportedOffline, decommissioned, quickSupport, otherOrg, otherPartner] =
    await insertDevices([
      a('bitlocker', 'windows'),
      { ...a('partial', 'linux'), siteId: f.p1.siteA2 },
      a('unencrypted', 'windows'),
      a('filevault-offline', 'macos', { status: 'offline' }),
      a('no-detail', 'linux'),
      a('unread', 'windows'),
      a('unreported-online', 'windows'),
      a('unreported-offline', 'macos', { status: 'offline' }),
      a('decommissioned', 'windows', { status: 'decommissioned' }),
      a('quick-support', 'windows', { isEphemeral: true }),
      { orgId: f.p1.orgB, siteId: f.p1.siteB1, hostname: 'tile-org-b', osType: 'windows' },
      { orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'tile-partner-2', osType: 'windows' },
    ]);
  // Protected: everything on, encrypted, compliant.
  await report(bitlocker!, f.p1.orgA, HEALTHY);
  // At risk (firewall off), partly encrypted with LUKS, a failing check.
  await report(partial!, f.p1.orgA, {
    provider: 'sophos', realTimeProtection: true, firewallEnabled: false, threatCount: 0, encryptionStatus: 'partial',
    encryptionDetails: { source: 'lsblk', volumes: [{ mount: '/', method: 'luks', protected: true }] },
    passwordPolicySummary: { checks: [{ key: 'a', pass: false }] },
  });
  // Unprotected: protection and firewall off, unencrypted, threats, below the thresholds.
  await report(unencrypted!, f.p1.orgA, UNPROTECTED);
  // Offline whatever it reported; firewall not read (in neither firewall tile).
  await report(filevaultOffline!, f.p1.orgA, {
    provider: 'crowdstrike', realTimeProtection: true, firewallEnabled: null, threatCount: 0, encryptionStatus: 'encrypted',
    encryptionDetails: { source: 'filevault' }, passwordPolicySummary: COMPLIANT,
  });
  // At risk (protection not read), encrypted with no method reported, no password policy reported.
  await report(noDetail!, f.p1.orgA, {
    provider: 'eset', realTimeProtection: null, firewallEnabled: true, threatCount: 0, encryptionStatus: 'encrypted',
    encryptionDetails: null, passwordPolicySummary: null,
  });
  // Every reading missing: encryption, firewall and password settings, protection on.
  await report(unread!, f.p1.orgA, {
    provider: 'eset', realTimeProtection: true, firewallEnabled: null, threatCount: 0, encryptionStatus: 'unknown',
    encryptionDetails: { source: 'bitlocker', volumes: [] }, passwordPolicySummary: { source: 'net accounts' },
  });
  // Devices the list never shows, each with a report that would move every tile.
  await report(decommissioned!, f.p1.orgA, UNPROTECTED);
  await report(quickSupport!, f.p1.orgA, UNPROTECTED);
  // Other tenants.
  await report(otherOrg!, f.p1.orgB, HEALTHY);
  await report(otherPartner!, f.p2.orgC, HEALTHY);
  return {
    bitlocker: bitlocker!, partial: partial!, unencrypted: unencrypted!, filevaultOffline: filevaultOffline!, noDetail: noDetail!,
    unreportedOnline: unreportedOnline!, unreportedOffline: unreportedOffline!, decommissioned: decommissioned!, quickSupport: quickSupport!,
    otherOrg: otherOrg!, otherPartner: otherPartner!,
  };
}

/** Organization A's tiles: six devices that reported, two that did not. */
const ORG_A = {
  encryption: { encrypted: 3, partial: 1, unencrypted: 1, stateUnknown: 1, notReported: 2, bitlocker: 1, filevault: 1, luks: 1, unknown: 2 },
  firewall: { total: 8, enabled: 2, disabled: 2, notReported: 2 },
  passwordPolicy: { total: 8, compliant: 2, nonCompliant: 2, unknown: 2, notReported: 2 },
  // The antivirus status ignores firewall, encryption and device state: the partly encrypted
  // device with its firewall off and the offline device are both protected (#14548).
  antivirus: { total: 8, protected: 4, unprotected: 1, unknown: 1, notReported: 2 },
};
const ORG_A_PROVIDERS = { windows_defender: 1, sophos: 1, other: 1, crowdstrike: 1, eset: 2 };

/** Every tile and provider count equals the list total under its condition, for the scope. */
async function expectTilesAreListTotals(caller: Caller, orgId: string | undefined, label: string) {
  const out: Record<string, Record<string, number>> = {};
  for (const [page, conditions] of Object.entries(PAGES)) {
    const tiles = await counts(caller, conditions, orgId);
    out[page] = tiles;
    for (const [key, condition] of Object.entries(conditions)) {
      expect({ label, page, key, total: (await listed(caller, orgId, condition)).total }).toEqual({ label, page, key, total: tiles[key] });
    }
  }
  // Encryption has no total tile of its own: its states and Not reported are the whole list.
  const e = out.encryption!;
  expect(e.encrypted! + e.partial! + e.unencrypted! + e.stateUnknown! + e.notReported!, `${label} encryption total`).toBe((await listed(caller, orgId, null)).total);
  // The page draws its "None" method tile from the Unencrypted count: the same devices.
  const none = await listed(caller, orgId, { field: 'securityStatus.encryptionMethod', operator: 'equals', value: 'none' });
  expect(none.ids, `${label} method none`).toEqual((await listed(caller, orgId, PAGES.encryption!.unencrypted!)).ids);
  const providers: Record<string, number> = {};
  for (const conditions of PROVIDER_PAGES) {
    const tiles = await counts(caller, conditions, orgId);
    for (const [key, condition] of Object.entries(conditions)) {
      expect({ label, key, total: (await listed(caller, orgId, condition)).total }).toEqual({ label, key, total: tiles[key] });
      if (tiles[key]) providers[providerOf(key)] = tiles[key]!;
    }
  }
  return { tiles: out, providers };
}

describe('the security pages\' tiles count what their lists show', () => {
  runDb('each tile equals the list total under its quick filter, in one organization and in every organization', async () => {
    const f = await seedTwoPartners();
    const d = await seedFleet(f);
    const partner = await partnerCaller(f.p1.id);

    const a = await expectTilesAreListTotals(partner, f.p1.orgA, 'org A');
    expect(a.tiles).toEqual(ORG_A);
    expect(a.providers).toEqual(ORG_A_PROVIDERS);

    // Every organization the partner reaches: org B's healthy device too, nothing of partner 2.
    const all = await expectTilesAreListTotals(partner, undefined, 'all');
    expect(all.tiles).toEqual({
      encryption: { ...ORG_A.encryption, encrypted: 4, bitlocker: 2 },
      firewall: { ...ORG_A.firewall, total: 9, enabled: 3 },
      passwordPolicy: { ...ORG_A.passwordPolicy, total: 9, compliant: 3 },
      antivirus: { ...ORG_A.antivirus, total: 9, protected: 5 },
    });
    expect(all.providers).toEqual({ ...ORG_A_PROVIDERS, windows_defender: 2 });

    // The devices with no report row are exactly "Not reported", and in no value's list.
    const unreported = [d.unreportedOnline, d.unreportedOffline].sort();
    expect((await listed(partner, undefined, NOT_REPORTED)).ids).toEqual(unreported);
    for (const [page, conditions] of [...Object.entries(PAGES), ...PROVIDER_PAGES.map((c, i) => [`providers ${i}`, c] as const)]) {
      for (const [key, condition] of Object.entries(conditions)) {
        if (!condition || condition === NOT_REPORTED) continue;
        const ids = (await listed(partner, undefined, condition)).ids;
        expect({ page, key, unreported: ids.filter((id) => unreported.includes(id)) }).toEqual({ page, key, unreported: [] });
      }
    }
    // Encryption's Key missing chip (no escrowed key, and its requirements: not
    // unencrypted or unknown, not Linux) lists the encrypted Windows and macOS devices with
    // no key, never a device with no report: the status requirement holds only
    // on a report.
    const KEY_MISSING = [
      is('recoveryKeyEscrowed', false),
      { field: 'securityStatus.encryptionStatus', operator: 'notEquals', value: 'unencrypted' },
      { field: 'securityStatus.encryptionStatus', operator: 'notEquals', value: 'unknown' },
      { field: 'osType', operator: 'notEquals', value: 'linux' },
    ];
    expect((await listed(partner, f.p1.orgA, is('recoveryKeyEscrowed', false))).ids).toEqual(expect.arrayContaining(unreported));
    expect((await listed(partner, f.p1.orgA, KEY_MISSING)).ids).toEqual([d.bitlocker, d.filevaultOffline].sort());

    // Never counted, whatever the tile: Quick Support, decommissioned, partner 2.
    const shown = new Set((await listed(partner, undefined, null)).ids);
    for (const id of [d.quickSupport, d.decommissioned, d.otherPartner]) expect(shown.has(id), id).toBe(false);
  });

  runDb('another organization\'s devices are never counted: organization, site-restricted and other-partner callers', async () => {
    const f = await seedTwoPartners();
    await seedFleet(f);

    const orgA = await orgCaller(f.p1.id, f.p1.orgA);
    const own = await expectTilesAreListTotals(orgA, undefined, 'org caller');
    expect(own.tiles).toEqual(ORG_A);
    expect(own.providers).toEqual(ORG_A_PROVIDERS);
    // Naming another organization is the list's 403, not a count of it.
    expect((await orgA.post({ query: pageQuery(f.p1.orgB), counts: [{ key: 'total' }] }, '/query/counts')).status).toBe(403);

    // Site A2 holds the partly encrypted device only.
    const siteA2 = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA2]);
    const site = await expectTilesAreListTotals(siteA2, undefined, 'site A2');
    expect(site.tiles.antivirus).toEqual({ total: 1, protected: 1, unprotected: 0, unknown: 0, notReported: 0 });
    expect(site.providers).toEqual({ sophos: 1 });

    const partner2 = await partnerCaller(f.p2.id);
    const other = await expectTilesAreListTotals(partner2, undefined, 'partner 2');
    expect(other.tiles.firewall).toEqual({ total: 1, enabled: 1, disabled: 0, notReported: 0 });
    expect(other.providers).toEqual({ windows_defender: 1 });
    expect((await partner2.post({ query: pageQuery(f.p1.orgA), counts: [{ key: 'total' }] }, '/query/counts')).status).toBe(403);
  });

  runDb('one counts request refuses more than 8; the provider breakdown fits in requests of at most 8', async () => {
    const f = await seedTwoPartners();
    const caller = await partnerCaller(f.p1.id);
    const nine = Array.from({ length: 9 }, (_, i) => ({ key: `k${i}` }));
    expect((await caller.post({ query: pageQuery(), counts: nine }, '/query/counts')).status).toBe(400);
    for (const conditions of PROVIDER_PAGES) expect(Object.keys(conditions).length).toBeLessThanOrEqual(8);
    expect(PROVIDER_PAGES.flatMap((c) => Object.values(c).map((condition) => condition.value)).sort()).toEqual([...PROVIDER_IDS].sort());
  });
});
