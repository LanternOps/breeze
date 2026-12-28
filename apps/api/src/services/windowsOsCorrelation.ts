import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../db';
import { devices, deviceVulnerabilities, osVulnerabilities, vulnerabilities } from '../db/schema';
import {
  emitCriticalDetected,
  emitRemediated,
  isCriticalCvss,
  isQuickSupportOrg,
  type CriticalDetection,
  type RemediatedDetection,
} from './vulnerabilityCorrelation';
import { computeRiskScore } from './vulnerabilityRiskScore';
import {
  deviceWindowsBuild,
  parseWindowsFixedVersion,
  windowsApplicability,
  windowsOsLine,
  type WindowsBuildFact,
} from './windowsApplicability';

const COMPONENT = 'os';
/** One transaction each: a device that is a year behind has thousands of rows. */
const DEVICES_PER_TRANSACTION = 25;
const INSERT_BATCH = 1000;

export interface WindowsCveFact extends WindowsBuildFact {
  vulnerabilityId: string;
  kbArticle: string | null;
  cveId: string;
  cvssScore: string | null;
  knownExploited: boolean | null;
  epssScore: string | null;
}

interface WindowsDevice {
  id: string;
  osType: string;
  osVersion: string | null;
  osBuild: string | null;
  architecture: string | null;
}

export interface WindowsVerdict {
  /** By vulnerability id. `kbArticle` is the update to install. */
  affected: Map<string, WindowsCveFact>;
  /** Neither affected nor fixed is proven: an open finding stays as it is. */
  unknown: Set<string>;
}

/** The update that fixes the CVE for good: the newest cumulative one, or the newest listed. */
function fixingFact(facts: readonly WindowsCveFact[]): WindowsCveFact {
  const rank = (f: WindowsCveFact) => [f.updateKind === 'cumulative' ? 1 : 0, parseWindowsFixedVersion(f.fixedVersion)?.ubr ?? -1] as const;
  return [...facts].sort((a, b) => rank(b)[0] - rank(a)[0] || rank(b)[1] - rank(a)[1])[0]!;
}

/**
 * Every CVE of the device's Windows line, judged over all its facts together.
 * Null when the device cannot be judged at all (its build is not readable, or no
 * advisory names its line): that is not evidence of a fix, so nothing changes.
 */
export function evaluateWindowsDevice(
  device: Omit<WindowsDevice, 'id'>,
  factsByLine: ReadonlyMap<string, ReadonlyMap<string, readonly WindowsCveFact[]>>,
): WindowsVerdict | null {
  const build = deviceWindowsBuild(device);
  if ('reason' in build) return null;
  const byCve = factsByLine.get(windowsOsLine(build.key));
  if (!byCve) return null;

  const verdict: WindowsVerdict = { affected: new Map(), unknown: new Set() };
  for (const [vulnerabilityId, facts] of byCve) {
    const { state } = windowsApplicability(device, facts);
    if (state === 'affected') verdict.affected.set(vulnerabilityId, fixingFact(facts));
    else if (state === 'unknown') verdict.unknown.add(vulnerabilityId);
  }
  return verdict;
}

export function windowsFactsByLine(facts: readonly WindowsCveFact[]): Map<string, Map<string, WindowsCveFact[]>> {
  const out = new Map<string, Map<string, WindowsCveFact[]>>();
  for (const fact of facts) {
    const line = out.get(fact.osLine) ?? new Map<string, WindowsCveFact[]>();
    line.set(fact.vulnerabilityId, [...(line.get(fact.vulnerabilityId) ?? []), fact]);
    out.set(fact.osLine, line);
  }
  return out;
}

/**
 * The findings about Windows itself (#2291).
 *
 * A device has ONE row per CVE, and MSRC lists many CVEs for Windows and for
 * another product. `os_component` says that Windows is a reason for the row, the
 * software link that a program is. The row stays open while either one holds: this
 * pass never closes a row that a program still explains, and the software pass
 * never closes one that Windows still explains.
 *
 * Events go out for critical CVEs only, and not for what a device already had at
 * its first pass. One monthly update closes about 800 findings per device, and an
 * org's event stream keeps 10,000 entries.
 */
export async function correlateWindowsOsVulns(
  orgId: string,
  opts?: { deviceIds?: string[] },
): Promise<{ created: number; resolved: number }> {
  const deviceIds = opts?.deviceIds;
  const total = { created: 0, resolved: 0 };
  if (deviceIds && deviceIds.length === 0) return total;

  const { windowsDevices, factsByLine } = await withSystemDbAccessContext(async () => {
    if (await isQuickSupportOrg(orgId)) return { windowsDevices: [], factsByLine: new Map() };
    const windowsDevices: WindowsDevice[] = await db
      .select({
        id: devices.id,
        osType: devices.osType,
        osVersion: devices.osVersion,
        osBuild: devices.osBuild,
        architecture: devices.architecture,
      })
      .from(devices)
      .where(and(
        eq(devices.orgId, orgId),
        eq(devices.osType, 'windows'),
        isNotNull(devices.osBuild),
        deviceIds ? inArray(devices.id, deviceIds) : undefined,
      ))
      // Devices on the same build share one evaluation.
      .orderBy(devices.osBuild, devices.osVersion, devices.architecture);
    const lines = new Set<string>();
    for (const device of windowsDevices) {
      const build = deviceWindowsBuild(device);
      if ('key' in build) lines.add(windowsOsLine(build.key));
    }
    if (lines.size === 0) return { windowsDevices: [], factsByLine: new Map() };
    const facts = await db
      .select({
        osLine: osVulnerabilities.osLine,
        fixedVersion: osVulnerabilities.fixedVersion,
        updateKind: osVulnerabilities.updateKind,
        kbArticle: osVulnerabilities.kbArticle,
        vulnerabilityId: osVulnerabilities.vulnerabilityId,
        cveId: vulnerabilities.cveId,
        cvssScore: vulnerabilities.cvssScore,
        knownExploited: vulnerabilities.knownExploited,
        epssScore: vulnerabilities.epssScore,
      })
      .from(osVulnerabilities)
      .innerJoin(vulnerabilities, eq(vulnerabilities.id, osVulnerabilities.vulnerabilityId))
      .where(and(
        eq(osVulnerabilities.platform, 'windows'),
        eq(osVulnerabilities.component, COMPONENT),
        inArray(osVulnerabilities.osLine, [...lines]),
      ));
    return {
      windowsDevices,
      factsByLine: windowsFactsByLine(facts.map((f) => ({ ...f, updateKind: f.updateKind ?? 'standalone' }))),
    };
  });

  let last: { key: string; verdict: WindowsVerdict | null } | undefined;
  const verdictOf = (device: WindowsDevice) => {
    const key = JSON.stringify([device.osVersion, device.osBuild, device.architecture]);
    if (last?.key !== key) last = { key, verdict: evaluateWindowsDevice(device, factsByLine) };
    return last.verdict;
  };

  for (let i = 0; i < windowsDevices.length; i += DEVICES_PER_TRANSACTION) {
    const judged = windowsDevices.slice(i, i + DEVICES_PER_TRANSACTION).flatMap((device) => {
      const verdict = verdictOf(device);
      return verdict ? [{ id: device.id, verdict }] : [];
    });
    if (judged.length === 0) continue;
    const result = await withSystemDbAccessContext(() => writeFindings(orgId, judged));
    total.created += result.created;
    total.resolved += result.resolved;
    await emitCriticalDetected(orgId, result.criticals);
    await emitRemediated(orgId, result.remediated);
  }
  return total;
}

const riskOf = (fact: WindowsCveFact) => computeRiskScore({
  cvssScore: fact.cvssScore == null ? null : Number(fact.cvssScore),
  knownExploited: fact.knownExploited === true,
  epssScore: fact.epssScore == null ? null : Number(fact.epssScore),
}).toFixed(2);

async function writeFindings(orgId: string, judged: Array<{ id: string; verdict: WindowsVerdict }>) {
  // Locked in id order, like the software pass and the inventory ingest, so the
  // three cannot deadlock. No write below takes a software_inventory lock.
  const rows = await db
    .select({
      id: deviceVulnerabilities.id,
      deviceId: deviceVulnerabilities.deviceId,
      vulnerabilityId: deviceVulnerabilities.vulnerabilityId,
      status: deviceVulnerabilities.status,
      softwareInventoryId: deviceVulnerabilities.softwareInventoryId,
      osComponent: deviceVulnerabilities.osComponent,
      osKbArticle: deviceVulnerabilities.osKbArticle,
    })
    .from(deviceVulnerabilities)
    .where(and(eq(deviceVulnerabilities.orgId, orgId), inArray(deviceVulnerabilities.deviceId, judged.map((d) => d.id))))
    .orderBy(deviceVulnerabilities.id)
    .for('update');

  const verdicts = new Map(judged.map((d) => [d.id, d.verdict]));
  const seen = new Set<string>();
  const seenBefore = new Set<string>();
  const mark: Array<{ id: string; kb: string | null }> = [];
  const reopen: Array<{ id: string; kb: string | null; risk: string }> = [];
  const unmark: string[] = [];
  const resolve: string[] = [];
  for (const row of rows) {
    const verdict = verdicts.get(row.deviceId)!;
    if (row.osComponent) seenBefore.add(row.deviceId);
    const fact = verdict.affected.get(row.vulnerabilityId);
    if (fact) {
      seen.add(`${row.deviceId}:${row.vulnerabilityId}`);
      if (row.status === 'patched') reopen.push({ id: row.id, kb: fact.kbArticle, risk: riskOf(fact) });
      else if (row.osComponent !== COMPONENT || row.osKbArticle !== fact.kbArticle) mark.push({ id: row.id, kb: fact.kbArticle });
    } else if (row.osComponent && row.status === 'open' && !verdict.unknown.has(row.vulnerabilityId)) {
      (row.softwareInventoryId ? unmark : resolve).push(row.id);
    }
  }

  const now = new Date();
  if (mark.length > 0) {
    await db.execute(sql`
      UPDATE device_vulnerabilities dv SET os_component = ${COMPONENT}, os_kb_article = x.kb, updated_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(mark)}::jsonb) AS x(id uuid, kb text) WHERE dv.id = x.id`);
  }
  if (reopen.length > 0) {
    // The software link of a closed row belongs to a finding that is over.
    await db.execute(sql`
      UPDATE device_vulnerabilities dv SET status = 'open', resolved_at = NULL, resolved_observation_id = NULL,
        software_inventory_id = NULL, match_confidence = NULL, risk_score = x.risk,
        os_component = ${COMPONENT}, os_kb_article = x.kb, updated_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(reopen)}::jsonb) AS x(id uuid, kb text, risk numeric) WHERE dv.id = x.id`);
  }
  if (unmark.length > 0) {
    await db.update(deviceVulnerabilities)
      .set({ osComponent: null, osKbArticle: null, updatedAt: now })
      .where(inJsonIds(unmark));
  }

  const criticals: CriticalDetection[] = [];
  const inserts: Array<typeof deviceVulnerabilities.$inferInsert> = [];
  const criticalVulnIds = new Set<string>();
  for (const { id: deviceId, verdict } of judged) {
    for (const [vulnerabilityId, fact] of verdict.affected) {
      if (seen.has(`${deviceId}:${vulnerabilityId}`)) continue;
      const riskScore = riskOf(fact);
      inserts.push({
        orgId, deviceId, vulnerabilityId, status: 'open', riskScore, detectedAt: now,
        osComponent: COMPONENT, osKbArticle: fact.kbArticle,
      });
      if (seenBefore.has(deviceId) && isCriticalCvss(fact.cvssScore)) {
        criticals.push({ deviceId, cveId: fact.cveId, cvssScore: fact.cvssScore, riskScore });
      }
    }
  }
  for (let i = 0; i < inserts.length; i += INSERT_BATCH) {
    await db.insert(deviceVulnerabilities).values(inserts.slice(i, i + INSERT_BATCH));
  }

  const closed = resolve.length === 0 ? [] : await db
    .update(deviceVulnerabilities)
    // The KB stays, so that the closed findings keep their group.
    .set({ status: 'patched', resolvedAt: now, updatedAt: now })
    .where(inJsonIds(resolve))
    .returning({
      id: deviceVulnerabilities.id,
      deviceId: deviceVulnerabilities.deviceId,
      vulnerabilityId: deviceVulnerabilities.vulnerabilityId,
    });
  if (closed.length > 0) {
    const scores = await db
      .select({ id: vulnerabilities.id, cvssScore: vulnerabilities.cvssScore })
      .from(vulnerabilities)
      .where(sql`${vulnerabilities.id} IN (SELECT (jsonb_array_elements_text(${JSON.stringify([...new Set(closed.map((r) => r.vulnerabilityId))])}::jsonb))::uuid)`);
    for (const row of scores) if (isCriticalCvss(row.cvssScore)) criticalVulnIds.add(row.id);
  }
  const remediated: RemediatedDetection[] = closed
    .filter((r) => criticalVulnIds.has(r.vulnerabilityId))
    .map((r) => ({ deviceVulnerabilityId: r.id, deviceId: r.deviceId, vulnerabilityId: r.vulnerabilityId }));

  return { created: inserts.length, resolved: closed.length, criticals, remediated };
}

/** One bind parameter, however many ids. */
const inJsonIds = (ids: string[]) =>
  sql`${deviceVulnerabilities.id} IN (SELECT (jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))::uuid)`;
