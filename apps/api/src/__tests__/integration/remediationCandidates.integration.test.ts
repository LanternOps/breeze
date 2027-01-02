/**
 * What `resolveRemediationTargets` matches, on real Postgres: which pending
 * patches are candidates for a finding, in which order, and which one the
 * approval gate then picks. Remediate and the "Ready" state both read it.
 *
 * Several tests pin behaviour that is easy to read past (a CVE match hides the
 * other steps even when it is not approved, a few different names normalize to
 * the same key). They describe what the resolver does, so that a change to it
 * is a decision and not an accident.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  devicePatches,
  patchApprovals,
  patches,
  softwareInventory,
  softwareProductResolutions,
  softwareProducts,
  softwareVulnerabilities,
  vulnerabilities,
} from '../../db/schema';
import {
  remediationCandidates,
  resolveRemediationTargets,
  type EligibleFinding,
  type RemediationResolution,
} from '../../services/vulnerabilityRemediation';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const CVE = 'CVE-2026-13082';

interface Fleet {
  partnerId: string;
  orgId: string;
  siteId: string;
  deviceId: string;
}

async function seedFleet(): Promise<Fleet> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  return { partnerId: partner.id, orgId: org.id, siteId: site.id, deviceId: device.id };
}

interface PatchSeed {
  source?: 'microsoft' | 'third_party';
  title: string;
  packageId?: string | null;
  /** The version this device was offered. */
  version?: string | null;
  cveIds?: string[];
  /** The release date this device reported. */
  released?: string;
  /** The shared catalog row's release date. */
  sharedReleaseDate?: string;
  category?: string;
  superseded?: boolean;
  status?: 'pending' | 'installed';
  scope?: 'user' | 'machine';
  deviceId?: string;
}

/** A patch row plus the device's own report of it. */
async function seedPatch(fleet: Fleet, p: PatchSeed): Promise<string> {
  const [patch] = await getTestDb()
    .insert(patches)
    .values({
      source: p.source ?? 'third_party',
      externalId: `candidate-${randomUUID()}`,
      title: p.title,
      packageId: p.packageId ?? null,
      cveIds: p.cveIds ?? null,
      releaseDate: p.sharedReleaseDate ?? null,
      supersededBy: p.superseded ? 'a-newer-update' : null,
    })
    .returning({ id: patches.id });
  await getTestDb().insert(devicePatches).values({
    deviceId: p.deviceId ?? fleet.deviceId,
    orgId: fleet.orgId,
    patchId: patch!.id,
    status: p.status ?? 'pending',
    scope: p.scope ?? null,
    availableVersion: p.version ?? null,
    reportedReleaseDate: p.released ?? null,
    reportedCategory: p.category ?? null,
  });
  return patch!.id;
}

const seedOsPatch = (fleet: Fleet, p: PatchSeed) =>
  seedPatch(fleet, { source: 'microsoft', category: 'security', ...p });

async function seedInventory(
  fleet: Fleet,
  sw: { name: string; vendor?: string | null; version?: string | null; deviceId?: string },
): Promise<string> {
  const [row] = await getTestDb()
    .insert(softwareInventory)
    .values({
      deviceId: sw.deviceId ?? fleet.deviceId,
      orgId: fleet.orgId,
      name: sw.name,
      vendor: sw.vendor ?? null,
      version: sw.version ?? null,
    })
    .returning({ id: softwareInventory.id });
  return row!.id;
}

/** A known CVE with vulnerable ranges on the product `name`/`vendor` resolves to. */
async function seedRanges(
  sw: { name: string; vendor: string | null },
  ranges: Array<Partial<Record<
    'versionStartIncluding' | 'versionStartExcluding' | 'versionEndIncluding' | 'versionEndExcluding', string
  >> & { platforms?: string[] }>,
): Promise<string> {
  const lookupName = sw.name.toLowerCase();
  const lookupVendor = sw.vendor?.toLowerCase() ?? null;
  const [vuln] = await getTestDb()
    .insert(vulnerabilities)
    .values({ cveId: CVE, source: 'nvd', description: 'candidate matching test', severity: 'high', rawPayload: {} })
    .returning({ id: vulnerabilities.id });
  const [product] = await getTestDb()
    .insert(softwareProducts)
    .values({
      normalizedName: lookupName,
      normalizedVendor: lookupVendor,
      cpe: 'cpe:2.3:a:example:product',
      cpeConfidence: 'curated',
    })
    .returning({ id: softwareProducts.id });
  await getTestDb().insert(softwareProductResolutions).values({
    lookupName,
    lookupVendor,
    normalizedName: lookupName,
    softwareProductId: product!.id,
    confidence: 'curated',
    matchedVia: 'curated',
    resolverVersion: 1,
    resolvedAt: new Date('2026-07-01T00:00:00Z'),
  });
  for (const range of ranges) {
    await getTestDb().insert(softwareVulnerabilities).values({
      productId: product!.id,
      vulnerabilityId: vuln!.id,
      ...range,
    });
  }
  return vuln!.id;
}

function finding(fleet: Fleet, over: Partial<EligibleFinding> = {}): EligibleFinding {
  const deviceId = over.deviceId ?? fleet.deviceId;
  return {
    dvId: randomUUID(),
    vulnerabilityId: randomUUID(),
    softwareInventoryId: null,
    cveId: CVE,
    device: { id: deviceId, siteId: fleet.siteId, orgId: fleet.orgId, osType: 'windows' },
    ...over,
    deviceId,
  };
}

async function decide(partnerId: string, patchId: string, status: 'approved' | 'rejected'): Promise<void> {
  const updated = await getTestDb()
    .update(patchApprovals)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(patchApprovals.partnerId, partnerId), eq(patchApprovals.patchId, patchId)))
    .returning({ id: patchApprovals.id });
  if (updated.length === 0) await getTestDb().insert(patchApprovals).values({ partnerId, patchId, status });
}

/** The way a request reads it: an organization user's own database context. */
const asOrgUser = <T>(fleet: Fleet, fn: () => Promise<T>): Promise<T> =>
  withDbAccessContext(
    {
      scope: 'organization',
      orgId: fleet.orgId,
      accessibleOrgIds: [fleet.orgId],
      currentPartnerId: fleet.partnerId,
    },
    fn,
  );

async function resolve(fleet: Fleet, f: EligibleFinding): Promise<RemediationResolution> {
  const out = await asOrgUser(fleet, () => resolveRemediationTargets([f]));
  expect([...out.keys()]).toEqual([f.dvId]);
  return out.get(f.dvId)!;
}

/**
 * The finding's whole candidate list, in order, read through the resolver
 * alone: approve every patch, note the one it picks, decline that one, repeat.
 */
async function candidateOrder(fleet: Fleet, f: EligibleFinding): Promise<string[]> {
  const all = await getTestDb()
    .selectDistinct({ id: devicePatches.patchId })
    .from(devicePatches)
    .where(eq(devicePatches.orgId, fleet.orgId));
  for (const { id } of all) await decide(fleet.partnerId, id, 'approved');
  const order: string[] = [];
  for (;;) {
    const r = await resolve(fleet, f);
    if (!r.ok) {
      expect(r.reason).toBe(order.length > 0 ? 'patch_not_approved' : 'no_available_patch');
      return order;
    }
    expect(order).not.toContain(r.patchId);
    order.push(r.patchId);
    await decide(fleet.partnerId, r.patchId, 'rejected');
  }
}

beforeEach(async () => {
  await withSystemDbAccessContext(async () => {
    await db.delete(softwareVulnerabilities);
    await db.delete(softwareProductResolutions);
    await db.delete(softwareProducts);
    await db.delete(vulnerabilities);
  });
});

describe('remediation candidates: CVE match', () => {
  runDb('lists the patches that name the CVE, newest release first', async () => {
    const fleet = await seedFleet();
    const old = await seedOsPatch(fleet, { title: 'A', cveIds: [CVE], released: '2026-01-10' });
    const newest = await seedOsPatch(fleet, { title: 'B', cveIds: ['CVE-2026-1', CVE], released: '2026-03-10' });
    const middle = await seedOsPatch(fleet, { title: 'C', cveIds: [CVE], released: '2026-02-10' });
    await seedOsPatch(fleet, { title: 'D', category: 'drivers', cveIds: ['CVE-2026-1'], released: '2026-04-10' });

    expect(await candidateOrder(fleet, finding(fleet))).toEqual([newest, middle, old]);
  });

  runDb('leaves out superseded, no longer pending, per-user and other devices\' patches', async () => {
    const fleet = await seedFleet();
    const other = await createDevice({ orgId: fleet.orgId, siteId: fleet.siteId });
    await seedPatch(fleet, { title: 'A', cveIds: [CVE], superseded: true });
    await seedPatch(fleet, { title: 'B', cveIds: [CVE], status: 'installed' });
    await seedPatch(fleet, { title: 'C', cveIds: [CVE], scope: 'user' });
    await seedPatch(fleet, { title: 'D', cveIds: [CVE], deviceId: other.id });

    expect(await candidateOrder(fleet, finding(fleet))).toEqual([]);
  });

  runDb('puts patches without a release date last', async () => {
    const fleet = await seedFleet();
    const undatedFirst = await seedPatch(fleet, { title: 'A', version: '9.0', cveIds: [CVE] });
    const dated = await seedPatch(fleet, { title: 'B', version: '1.0', cveIds: [CVE], released: '2020-01-01' });
    const undatedLast = await seedPatch(fleet, { title: 'C', version: '8.0', cveIds: [CVE] });

    const order = await candidateOrder(fleet, finding(fleet));

    expect(order[0]).toBe(dated);
    // Nothing orders the undated ones among themselves, version included.
    expect(order.slice(1).sort()).toEqual([undatedFirst, undatedLast].sort());
  });

  runDb('reads the shared release date on Windows updates only', async () => {
    const fleet = await seedFleet();
    const reported = { title: 'A', cveIds: [CVE], released: '2026-01-10' };
    const shared = { title: 'B', cveIds: [CVE], sharedReleaseDate: '2026-06-10' };
    const osReported = await seedOsPatch(fleet, reported);
    const osShared = await seedOsPatch(fleet, shared);
    expect(await candidateOrder(fleet, finding(fleet))).toEqual([osShared, osReported]);

    const second = await seedFleet();
    const appReported = await seedPatch(second, reported);
    const appShared = await seedPatch(second, shared);
    expect(await candidateOrder(second, finding(second))).toEqual([appReported, appShared]);
  });

  runDb('does not check the product, the installed version or the vulnerable range', async () => {
    const fleet = await seedFleet();
    const chrome = { name: 'Google Chrome', vendor: 'Google LLC' };
    const softwareInventoryId = await seedInventory(fleet, { ...chrome, version: '140.0' });
    const vulnerabilityId = await seedRanges(chrome, [{ versionEndExcluding: '141.0' }]);
    // Two browsers share an engine, so both updates can name the same CVE.
    const edge = await seedPatch(fleet, {
      title: 'Microsoft Edge', packageId: 'Microsoft.Edge', version: '140.0', cveIds: [CVE], released: '2026-02-01',
    });
    const stale = await seedPatch(fleet, {
      title: 'Google Chrome', packageId: 'Google.Chrome', version: '140.0', cveIds: [CVE], released: '2026-01-01',
    });

    expect(await candidateOrder(fleet, finding(fleet, { softwareInventoryId, vulnerabilityId }))).toEqual([edge, stale]);
  });
});

describe('remediation candidates: installed product', () => {
  const FIREFOX = { name: 'Mozilla Firefox (x64 en-US)', vendor: 'Mozilla', version: '128.0' };

  runDb('lists the product\'s pending updates, newest release first', async () => {
    const fleet = await seedFleet();
    const softwareInventoryId = await seedInventory(fleet, FIREFOX);
    const update = { title: 'Mozilla Firefox', packageId: 'Mozilla.Firefox' };
    const old = await seedPatch(fleet, { ...update, version: '129.0', released: '2026-01-10' });
    const undated = await seedPatch(fleet, { ...update, version: '131.0' });
    const newest = await seedPatch(fleet, { ...update, version: '130.0', released: '2026-02-10' });

    expect(await candidateOrder(fleet, finding(fleet, { softwareInventoryId }))).toEqual([newest, old, undated]);
  });

  runDb('leaves out superseded, no longer pending, per-user, Windows Update and already installed versions', async () => {
    const fleet = await seedFleet();
    const softwareInventoryId = await seedInventory(fleet, FIREFOX);
    const update = { title: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', version: '129.0' };
    await seedPatch(fleet, { ...update, superseded: true });
    await seedPatch(fleet, { ...update, status: 'installed' });
    await seedPatch(fleet, { ...update, scope: 'user' });
    await seedPatch(fleet, { ...update, source: 'microsoft' });
    await seedPatch(fleet, { ...update, version: ' 128.0 ' });

    expect(await candidateOrder(fleet, finding(fleet, { softwareInventoryId }))).toEqual([]);
  });

  runDb('does not use the inventory row of another device', async () => {
    const fleet = await seedFleet();
    const other = await createDevice({ orgId: fleet.orgId, siteId: fleet.siteId });
    const softwareInventoryId = await seedInventory(fleet, { ...FIREFOX, deviceId: other.id });
    await seedPatch(fleet, { title: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', version: '129.0' });

    expect(await candidateOrder(fleet, finding(fleet, { softwareInventoryId }))).toEqual([]);
  });

  runDb.each([
    ['a longer edition name', { name: 'Mozilla Firefox', vendor: 'Mozilla' }, { title: 'Mozilla Firefox ESR', packageId: 'Mozilla.Firefox.ESR' }],
    ['a shorter edition name', { name: 'Mozilla Firefox ESR', vendor: 'Mozilla' }, { title: 'Mozilla Firefox', packageId: 'Mozilla.Firefox' }],
    ['a release channel', { name: 'Google Chrome', vendor: 'Google LLC' }, { title: 'Google Chrome Beta', packageId: 'Google.Chrome.Beta' }],
    ['another major release', { name: 'Python 3.11', vendor: 'Python Software Foundation' }, { title: 'Python 3.12', packageId: 'Python.Python.3.12' }],
    ['a version kept in the installed name', { name: '7-Zip 24.07 (x64)', vendor: 'Igor Pavlov' }, { title: '7-Zip', packageId: '7zip.7zip' }],
    ['the bare name of another vendor\'s product', { name: 'Adobe Reader', vendor: 'Adobe' }, { title: 'Reader', packageId: 'Foxit.Reader' }],
    ['a bare name with no package id', { name: 'Adobe Reader', vendor: 'Adobe' }, { title: 'Reader', packageId: null }],
    ['a vendor recorded with its legal suffix', { name: 'Google Chrome', vendor: 'Google LLC' }, { title: 'Chrome', packageId: 'Google.Chrome' }],
  ])('does not match a near-miss name: %s', async (_label, installed, update) => {
    const fleet = await seedFleet();
    const softwareInventoryId = await seedInventory(fleet, { ...installed, version: '1.0' });
    await seedPatch(fleet, { ...update, version: '2.0' });

    expect(await candidateOrder(fleet, finding(fleet, { softwareInventoryId }))).toEqual([]);
  });

  // The name key drops punctuation and anything in parentheses, and a full-name
  // match does not look at the vendor. These pairs therefore match.
  runDb.each([
    ['architecture and locale', { name: 'Mozilla Firefox (x64 en-US)', vendor: 'Mozilla' }, { title: 'Mozilla Firefox', packageId: 'Mozilla.Firefox' }],
    ['the vendor prefix, when the package id names the vendor', { name: 'Mozilla Firefox', vendor: 'Mozilla' }, { title: 'Firefox', packageId: 'Mozilla.Firefox' }],
    ['a channel in parentheses', { name: 'Example Editor (Preview)', vendor: 'Example' }, { title: 'Example Editor', packageId: 'Example.Editor' }],
    ['punctuation that tells two products apart', { name: 'Notepad++', vendor: 'Notepad++ Team' }, { title: 'Notepad', packageId: 'Example.Notepad' }],
    ['the same name from another vendor', { name: 'Reader', vendor: 'Adobe' }, { title: 'Reader', packageId: 'Foxit.Reader' }],
  ])('matches in spite of a difference in %s', async (_label, installed, update) => {
    const fleet = await seedFleet();
    const softwareInventoryId = await seedInventory(fleet, { ...installed, version: '1.0' });
    const patchId = await seedPatch(fleet, { ...update, version: '2.0' });

    expect(await candidateOrder(fleet, finding(fleet, { softwareInventoryId }))).toEqual([patchId]);
  });

  runDb('drops a name two packages share', async () => {
    const fleet = await seedFleet();
    const softwareInventoryId = await seedInventory(fleet, { name: 'Example Runtime (x64)', vendor: 'Example', version: '1.0' });
    await seedPatch(fleet, { title: 'Example Runtime (x64)', packageId: 'Example.Runtime.x64', version: '2.0' });
    await seedPatch(fleet, { title: 'Example Runtime (x86)', packageId: 'Example.Runtime.x86', version: '2.0' });

    expect(await candidateOrder(fleet, finding(fleet, { softwareInventoryId }))).toEqual([]);
  });

  describe('vulnerable range', () => {
    async function versionsLeft(
      ranges: Parameters<typeof seedRanges>[1],
      versions: Array<string | null>,
      over: Partial<EligibleFinding> = {},
    ): Promise<Array<string | null>> {
      const fleet = await seedFleet();
      const softwareInventoryId = await seedInventory(fleet, FIREFOX);
      const vulnerabilityId = await seedRanges(FIREFOX, ranges);
      const versionById = new Map<string, string | null>();
      for (const [i, version] of versions.entries()) {
        const id = await seedPatch(fleet, {
          title: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', version,
          // Release order = the order given.
          released: `2026-01-${String(28 - i).padStart(2, '0')}`,
        });
        versionById.set(id, version);
      }
      const order = await candidateOrder(fleet, finding(fleet, { softwareInventoryId, vulnerabilityId, ...over }));
      return order.map((id) => versionById.get(id)!);
    }

    runDb('drops a version still inside the range and keeps the rest in order', async () => {
      expect(await versionsLeft([{ versionEndExcluding: '130.0' }], ['129.9', '131.0', '129.0', '130.0']))
        .toEqual(['131.0', '130.0']);
    });

    runDb('checks every range of the CVE', async () => {
      expect(await versionsLeft(
        [{ versionEndIncluding: '129.0' }, { versionStartIncluding: '130.0', versionEndExcluding: '130.5' }],
        ['129.0', '129.5', '130.0', '130.5'],
      )).toEqual(['129.5', '130.5']);
    });

    runDb('ignores a range that applies to mobile platforms only (#15185)', async () => {
      expect(await versionsLeft(
        [{ versionEndExcluding: '130.0' }, { versionEndExcluding: '140.0', platforms: [] }],
        ['129.0', '131.0'],
      )).toEqual(['131.0']);
    });

    runDb('leaves no candidate when every version is still vulnerable', async () => {
      expect(await versionsLeft([{ versionEndExcluding: '130.0' }], ['129.0'])).toEqual([]);
    });

    runDb('keeps a patch whose version is unknown', async () => {
      expect(await versionsLeft([{ versionEndExcluding: '130.0' }], [null, '129.0'])).toEqual([null]);
    });

    runDb('keeps the patch when the CVE has no known range for the product', async () => {
      // A row without any bound says nothing about the version.
      expect(await versionsLeft([{}], ['129.0'])).toEqual(['129.0']);
      await withSystemDbAccessContext(async () => {
        await db.delete(softwareVulnerabilities);
        await db.delete(softwareProductResolutions);
        await db.delete(softwareProducts);
        await db.delete(vulnerabilities);
      });
      // Ranges exist, but for another CVE.
      expect(await versionsLeft([{ versionEndExcluding: '130.0' }], ['129.0'], { vulnerabilityId: randomUUID() }))
        .toEqual(['129.0']);
    });
  });
});

describe('remediation candidates: Windows cumulative update', () => {
  runDb('lists security updates newest first, with Windows cumulatives ahead of the others', async () => {
    const fleet = await seedFleet();
    const dotnet = await seedOsPatch(fleet, { title: '2026-09 Cumulative Update for .NET Framework 4.8.1', released: '2026-09-09' });
    const august = await seedOsPatch(fleet, { title: '2026-08 Cumulative Update for Windows 11', released: '2026-08-12' });
    const undated = await seedOsPatch(fleet, { title: 'Cumulative Update for Windows 11' });
    const september = await seedOsPatch(fleet, { title: '2026-09 Cumulative Update for Windows 11', released: '2026-09-08' });

    expect(await candidateOrder(fleet, finding(fleet))).toEqual([september, august, undated, dotnet]);
  });

  runDb('leaves out other categories, superseded, no longer pending and third-party updates', async () => {
    const fleet = await seedFleet();
    const title = '2026-09 Cumulative Update for Windows 11';
    await seedOsPatch(fleet, { title, category: 'definitions' });
    await seedOsPatch(fleet, { title, superseded: true });
    await seedOsPatch(fleet, { title, status: 'installed' });
    await seedPatch(fleet, { title, category: 'security' });

    expect(await candidateOrder(fleet, finding(fleet))).toEqual([]);
  });

  runDb('applies to Windows devices only', async () => {
    const fleet = await seedFleet();
    await seedOsPatch(fleet, { title: '2026-09 Cumulative Update for Windows 11' });
    const f = finding(fleet);

    expect(await candidateOrder(fleet, { ...f, device: { ...f.device, osType: 'linux' } })).toEqual([]);
  });
});

describe('remediation candidates: which step answers', () => {
  runDb('a CVE match hides the product match, approved or not', async () => {
    const fleet = await seedFleet();
    const softwareInventoryId = await seedInventory(fleet, { name: 'Mozilla Firefox', vendor: 'Mozilla', version: '128.0' });
    const byCve = await seedPatch(fleet, { title: 'Another product', version: '1.0', cveIds: [CVE], released: '2026-01-01' });
    const byProduct = await seedPatch(fleet, {
      title: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', version: '129.0', released: '2026-02-01',
    });
    const f = finding(fleet, { softwareInventoryId });

    expect(await candidateOrder(fleet, f)).toEqual([byCve]);
    await decide(fleet.partnerId, byProduct, 'approved');
    expect(await resolve(fleet, f)).toEqual({ ok: false, reason: 'patch_not_approved' });
  });

  runDb('a CVE match hides the Windows cumulative update, approved or not', async () => {
    const fleet = await seedFleet();
    const byCve = await seedOsPatch(fleet, { title: 'Security Update', cveIds: [CVE], released: '2026-01-01' });
    const cumulative = await seedOsPatch(fleet, { title: '2026-09 Cumulative Update for Windows 11', released: '2026-09-08' });

    expect(await candidateOrder(fleet, finding(fleet))).toEqual([byCve]);
    await decide(fleet.partnerId, cumulative, 'approved');
    expect(await resolve(fleet, finding(fleet))).toEqual({ ok: false, reason: 'patch_not_approved' });
  });

  runDb('a finding on installed software never takes the Windows cumulative update', async () => {
    const fleet = await seedFleet();
    const softwareInventoryId = await seedInventory(fleet, { name: 'Mozilla Firefox', vendor: 'Mozilla', version: '128.0' });
    await seedOsPatch(fleet, { title: '2026-09 Cumulative Update for Windows 11', released: '2026-09-08' });

    expect(await candidateOrder(fleet, finding(fleet, { softwareInventoryId }))).toEqual([]);
  });

  runDb('answers each finding of a batch by its own step and its own device', async () => {
    const fleet = await seedFleet();
    const second = await createDevice({ orgId: fleet.orgId, siteId: fleet.siteId });
    const product = { name: 'Mozilla Firefox', vendor: 'Mozilla', version: '128.0' };
    const update = { title: 'Mozilla Firefox', packageId: 'Mozilla.Firefox', version: '129.0' };
    const byCve = await seedPatch(fleet, { title: 'Another product', cveIds: [CVE] });
    const firefoxFirst = await seedPatch(fleet, update);
    const firefoxSecond = await seedPatch(fleet, { ...update, deviceId: second.id });
    const cumulative = await seedOsPatch(fleet, { title: '2026-09 Cumulative Update for Windows 11' });
    for (const id of [byCve, firefoxFirst, firefoxSecond, cumulative]) await decide(fleet.partnerId, id, 'approved');

    const cve = finding(fleet);
    const appFirst = finding(fleet, { cveId: 'CVE-2026-1', softwareInventoryId: await seedInventory(fleet, product) });
    const appSecond = finding(fleet, {
      deviceId: second.id,
      softwareInventoryId: await seedInventory(fleet, { ...product, deviceId: second.id }),
    });
    const os = finding(fleet, { cveId: 'CVE-2026-2' });
    const nothing = finding(fleet, { deviceId: second.id });
    const batch = [cve, appFirst, appSecond, os, nothing];

    const out = await asOrgUser(fleet, () => resolveRemediationTargets(batch));

    expect(batch.map((f) => out.get(f.dvId))).toEqual([
      { ok: true, patchId: byCve },
      { ok: true, patchId: firefoxFirst },
      { ok: true, patchId: firefoxSecond },
      { ok: true, patchId: cumulative },
      { ok: false, reason: 'no_available_patch' },
    ]);
    expect(out.size).toBe(batch.length);
  });
});

describe('remediation candidates: approval filter', () => {
  runDb('takes the first candidate the device\'s partner approved', async () => {
    const fleet = await seedFleet();
    const old = await seedPatch(fleet, { title: 'A', cveIds: [CVE], released: '2026-01-01' });
    const middle = await seedPatch(fleet, { title: 'B', cveIds: [CVE], released: '2026-02-01' });
    const newest = await seedPatch(fleet, { title: 'C', cveIds: [CVE], released: '2026-03-01' });
    const f = finding(fleet);

    expect(await resolve(fleet, f)).toEqual({ ok: false, reason: 'patch_not_approved' });

    const otherPartner = await createPartner();
    await decide(otherPartner.id, newest, 'approved');
    expect(await resolve(fleet, f)).toEqual({ ok: false, reason: 'patch_not_approved' });

    await decide(fleet.partnerId, old, 'approved');
    await decide(fleet.partnerId, middle, 'approved');
    await decide(fleet.partnerId, newest, 'rejected');
    expect(await resolve(fleet, f)).toEqual({ ok: true, patchId: middle });
  });
});

describe('remediationCandidates', () => {
  runDb('gives each finding its patches and the step that matched, whatever their approval', async () => {
    const fleet = await seedFleet();
    const softwareInventoryId = await seedInventory(fleet, { name: 'Mozilla Firefox', vendor: 'Mozilla', version: '128.0' });
    const update = { title: 'Mozilla Firefox', packageId: 'Mozilla.Firefox' };
    const byCve = await seedPatch(fleet, { title: 'Another product', cveIds: [CVE] });
    const firefoxOld = await seedPatch(fleet, { ...update, version: '129.0', released: '2026-01-01' });
    const firefoxNew = await seedPatch(fleet, { ...update, version: '130.0', released: '2026-02-01' });
    const cumulative = await seedOsPatch(fleet, { title: '2026-09 Cumulative Update for Windows 11' });
    await decide(fleet.partnerId, firefoxOld, 'approved');
    await decide(fleet.partnerId, firefoxNew, 'rejected');

    const cve = finding(fleet, { softwareInventoryId });
    const app = finding(fleet, { cveId: 'CVE-2026-1', softwareInventoryId });
    const os = finding(fleet, { cveId: 'CVE-2026-2' });
    const nothing = finding(fleet, { cveId: 'CVE-2026-3', softwareInventoryId: randomUUID() });

    const out = await asOrgUser(fleet, () => remediationCandidates([cve, app, os, nothing]));

    expect(Object.fromEntries(out)).toEqual({
      [cve.dvId]: { matchedBy: 'cve', patchIds: [byCve] },
      [app.dvId]: { matchedBy: 'installed_product', patchIds: [firefoxNew, firefoxOld] },
      [os.dvId]: { matchedBy: 'windows_cumulative', patchIds: [cumulative] },
    });
  });

  runDb('returns nothing for no findings', async () => {
    const fleet = await seedFleet();
    expect((await asOrgUser(fleet, () => remediationCandidates([]))).size).toBe(0);
  });
});
