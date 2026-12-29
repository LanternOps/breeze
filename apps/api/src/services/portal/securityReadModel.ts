import type {
  SecurityDeviceRow,
  SecurityDevicesDto,
  SecurityOverviewDto,
  ThreatSourceCounts,
} from '@breeze/shared';
import { and, asc, desc, eq, gte, isNull, or, sql } from 'drizzle-orm';
import { db } from '../../db';
import {
  devices,
  deviceVulnerabilities,
  edrDetections,
  huntressIncidents,
  securityPostureOrgSnapshots,
  securityStatus,
  securityThreats,
  s1Threats,
} from '../../db/schema';
import { prettySecurityProvider } from '../securityComplianceReportProducts';
import { getSecurityPostureTrend } from '../securityPosture';
import { effectivePatchSeverityFor } from '../patchSeverityOverlay';
import { edrEndpointLinkedSql, edrEndpointProtectedSql, isEdrVisibilityEnabled } from './edrVisibility';
import { PORTAL_EDR_LABEL, classifyDeviceProtection } from './protection';
import { vulnerabilitySeverityForFindings } from './vulnerabilityCatalog';
import { activeAgentIntegrationIdsForOrg, agentOfActiveIntegration } from '../securityIntegrationDisconnect';

function scoreBand(
  score: number,
): 'strong' | 'good' | 'fair' | 'at_risk' {
  if (score >= 80) return 'strong';
  if (score >= 60) return 'good';
  if (score >= 40) return 'fair';
  return 'at_risk';
}

export async function securityScoreTile(orgId: string, now: Date) {
  const [rows, trend] = await Promise.all([
    db
      .select({
        overallScore: securityPostureOrgSnapshots.overallScore,
        capturedAt: securityPostureOrgSnapshots.capturedAt,
      })
      .from(securityPostureOrgSnapshots)
      .where(eq(securityPostureOrgSnapshots.orgId, orgId))
      .orderBy(desc(securityPostureOrgSnapshots.capturedAt))
      .limit(1),
    getSecurityPostureTrend({ orgId, days: 31 }),
  ]);

  const latest = rows[0];
  if (!latest) {
    return {
      status: 'no_data' as const,
      score: null,
      band: null,
      delta30d: null,
      capturedAt: null,
    };
  }

  const latestAt = latest.capturedAt.getTime();
  const targetAt = latestAt - 30 * 86_400_000;
  const oldestEligibleAt = latestAt - 20 * 86_400_000;
  const prior = trend
    .map((point) => ({
      point,
      timestamp: new Date(String(point.timestamp)).getTime(),
    }))
    .filter(({ timestamp }) =>
      Number.isFinite(timestamp) && timestamp <= oldestEligibleAt,
    )
    .sort((a, b) =>
      Math.abs(a.timestamp - targetAt) - Math.abs(b.timestamp - targetAt),
    )[0]?.point;

  return {
    status:
      now.getTime() - latest.capturedAt.getTime() > 86_400_000
        ? 'stale' as const
        : 'ok' as const,
    score: latest.overallScore,
    band: scoreBand(latest.overallScore),
    delta30d:
      typeof prior?.overall === 'number'
        ? latest.overallScore - prior.overall
        : null,
    capturedAt: latest.capturedAt.toISOString(),
  };
}

export async function devicesProtectedTile(orgId: string, now: Date) {
  const edrVisible = await isEdrVisibilityEnabled(orgId);
  // #12726: agents of a disconnected integration are not protection.
  const activeIntegrations = await activeAgentIntegrationIdsForOrg(orgId);
  const rows = await db
    .select({
      id: devices.id,
      realTimeProtection: securityStatus.realTimeProtection,
      provider: securityStatus.provider,
      hasS1Agent: sql<boolean>`exists (
        select 1 from s1_agents s1
        where s1.org_id = ${orgId}
          and s1.device_id = ${devices.id}
          and ${agentOfActiveIntegration(sql`s1.integration_id`, activeIntegrations.sentinelone)}
      )`,
      hasHuntressAgent: sql<boolean>`exists (
        select 1 from huntress_agents ha
        where ha.org_id = ${orgId}
          and ha.device_id = ${devices.id}
          and ${agentOfActiveIntegration(sql`ha.integration_id`, activeIntegrations.huntress)}
      )`,
      ...(edrVisible ? { hasEdrEndpoint: edrEndpointProtectedSql(orgId, now) } : {}),
    })
    .from(devices)
    .leftJoin(
      securityStatus,
      and(
        eq(securityStatus.deviceId, devices.id),
        eq(securityStatus.orgId, orgId),
      ),
    )
    .where(and(eq(devices.orgId, orgId), eq(devices.isEphemeral, false)))
    .orderBy(asc(devices.id));

  if (rows.length === 0) {
    return {
      status: 'no_data' as const,
      protected: null,
      unprotected: null,
      unknown: null,
      total: null,
      asOf: now.toISOString(),
    };
  }

  const counts = { protected: 0, unprotected: 0, unknown: 0 };
  for (const row of rows) {
    counts[classifyDeviceProtection({
      securityStatus: row.provider
        ? {
            provider: row.provider!,
            realTimeProtection: row.realTimeProtection,
          }
        : null,
      hasS1Agent: row.hasS1Agent,
      hasHuntressAgent: row.hasHuntressAgent,
      hasEdrEndpoint: edrVisible && row.hasEdrEndpoint === true,
    })] += 1;
  }

  return {
    status: 'ok' as const,
    ...counts,
    total: rows.length,
    asOf: now.toISOString(),
  };
}

// ---- W05 - security overview + devices ----
const WEEK_MS = 7 * 86_400_000;

// The `edr` key exists only when the org's enableEdrVisibility flag is on, so a
// portal with the flag off serializes byte-identically to before EDR existed.
const sourceCounts = (edrVisible: boolean): ThreatSourceCounts => ({
  native: 0,
  sentinelOne: 0,
  huntress: 0,
  ...(edrVisible ? { edr: 0 } : {}),
});

function emptyWeeks(now: Date, edrVisible: boolean) {
  const first = new Date(now.getTime() - 8 * WEEK_MS);
  return Array.from({ length: 8 }, (_, index) => ({
    weekStart: new Date(first.getTime() + index * WEEK_MS)
      .toISOString().slice(0, 10),
    detected: 0,
    resolved: 0,
    detectedBySource: sourceCounts(edrVisible),
    resolvedBySource: sourceCounts(edrVisible),
  }));
}

export async function securityOverview(
  orgId: string,
  args: { days: number; timezone: string; now: Date },
): Promise<SecurityOverviewDto> {
  const days = Math.min(90, Math.max(1, args.days));
  const threatSince = new Date(args.now.getTime() - 8 * WEEK_MS);
  const edrVisible = await isEdrVisibilityEnabled(orgId);

  const [trend, nativeRows, s1Rows, huntressRows, findingRows, edrRows] =
    await Promise.all([
      getSecurityPostureTrend({ orgId, days }),
      db.select({
        status: securityThreats.status,
        detectedAt: securityThreats.detectedAt,
        resolvedAt: securityThreats.resolvedAt,
      }).from(securityThreats).where(and(
        eq(securityThreats.orgId, orgId),
        or(
          gte(securityThreats.detectedAt, threatSince),
          gte(securityThreats.resolvedAt, threatSince),
        ),
      )),
      db.select({
        detectedAt: s1Threats.detectedAt,
        resolvedAt: s1Threats.resolvedAt,
      }).from(s1Threats).where(and(
        eq(s1Threats.orgId, orgId),
        or(
          gte(s1Threats.detectedAt, threatSince),
          gte(s1Threats.resolvedAt, threatSince),
        ),
      )),
      db.select({
        detectedAt: huntressIncidents.reportedAt,
        resolvedAt: huntressIncidents.resolvedAt,
      }).from(huntressIncidents).where(and(
        eq(huntressIncidents.orgId, orgId),
        or(
          gte(huntressIncidents.reportedAt, threatSince),
          gte(huntressIncidents.resolvedAt, threatSince),
        ),
      )),
      db.select({
        vulnerabilityId: deviceVulnerabilities.vulnerabilityId,
        detectedAt: deviceVulnerabilities.detectedAt,
      }).from(deviceVulnerabilities).where(and(
        eq(deviceVulnerabilities.orgId, orgId),
        eq(deviceVulnerabilities.status, 'open'),
      )),
      // Tombstoned rows (detached_at set by a tenant remap) belong to no
      // customer anymore and are excluded. Skipped entirely when the flag is
      // off: zero EDR influence.
      edrVisible
        ? db.select({
            detectedAt: edrDetections.detectedAt,
            resolvedAt: edrDetections.resolvedAt,
          }).from(edrDetections).where(and(
            eq(edrDetections.orgId, orgId),
            isNull(edrDetections.detachedAt),
            or(
              gte(edrDetections.detectedAt, threatSince),
              gte(edrDetections.resolvedAt, threatSince),
            ),
          ))
        : Promise.resolve([] as Array<{ detectedAt: Date | null; resolvedAt: Date | null }>),
    ]);

  const scoreHistory = trend.map((point) => ({
    capturedAt: String(point.timestamp),
    score: Number(point.overall),
  }));
  const score = scoreHistory.at(-1)?.score ?? null;
  const weeks = emptyWeeks(args.now, edrVisible);
  const addEvents = (
    source: keyof ThreatSourceCounts,
    rows: Array<{ detectedAt: Date | null; resolvedAt: Date | null }>,
  ) => {
    for (const row of rows) {
      for (const [kind, value] of [
        ['detected', row.detectedAt],
        ['resolved', row.resolvedAt],
      ] as const) {
        if (!value) continue;
        const index = Math.floor(
          (value.getTime() - threatSince.getTime()) / WEEK_MS,
        );
        if (index < 0 || index > 7) continue;
        weeks[index]![kind] += 1;
        const bySource = weeks[index]![kind === 'detected'
          ? 'detectedBySource'
          : 'resolvedBySource'];
        bySource[source] = (bySource[source] ?? 0) + 1;
      }
    }
  };
  // A restore stores 'allowed' and sets resolved_at, but the file is back on the
  // device: found, not cleared.
  addEvents('native', nativeRows.map((row) => (row.status === 'allowed' ? { ...row, resolvedAt: null } : row)));
  addEvents('sentinelOne', s1Rows);
  addEvents('huntress', huntressRows);
  if (edrVisible) addEvents('edr', edrRows);

  let catalog = new Map<string, { severity: string; isKev: boolean }>();
  try {
    catalog = await vulnerabilitySeverityForFindings(
      [...new Set(findingRows.map((row) => row.vulnerabilityId))],
    );
  } catch {
    // The adapter maps unknown ids to `unknown`; this remains defensive for a
    // catalog outage so one gap cannot 500 the whole customer overview.
  }

  const openBySeverity: Record<string, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    unknown: 0,
  };
  let kevCount = 0;
  for (const finding of findingRows) {
    const item = catalog.get(finding.vulnerabilityId);
    const severity = item?.severity.toLowerCase() ?? 'unknown';
    const bucket = Object.hasOwn(openBySeverity, severity)
      ? severity
      : 'unknown';
    openBySeverity[bucket] = (openBySeverity[bucket] ?? 0) + 1;
    if (item?.isKev === true) kevCount += 1;
  }

  return {
    dataStatus:
      trend.length || nativeRows.length || s1Rows.length ||
      huntressRows.length || findingRows.length || edrRows.length
        ? 'ok'
        : 'no_data',
    asOf: args.now.toISOString(),
    score,
    band: score == null ? null : scoreBand(score),
    scoreHistory,
    threatEvents: {
      label: 'Endpoint threat events',
      weeks,
    },
    vulnerabilities: {
      openBySeverity,
      kevCount,
      lastDetectedAt: findingRows
        .map((row) => row.detectedAt)
        .sort((a, b) => b.getTime() - a.getTime())[0]
        ?.toISOString() ?? null,
    },
  };
}

function avProductNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const product = item as Record<string, unknown>;
    const name = typeof product.displayName === 'string'
      ? product.displayName
      : typeof product.provider === 'string'
        ? prettySecurityProvider(product.provider)
        : null;
    return name?.trim() ? [name.trim()] : [];
  });
}

export async function securityDevicesPage(
  orgId: string,
  args: {
    page: number;
    limit: number;
    timezone: string;
    now: Date;
  },
): Promise<SecurityDevicesDto> {
  const offset = (args.page - 1) * args.limit;
  const edrVisible = await isEdrVisibilityEnabled(orgId);
  // #12726: agents of a disconnected integration are not protection.
  const activeIntegrations = await activeAgentIntegrationIdsForOrg(orgId);
  const hasS1Agent = sql<boolean>`exists (
    select 1 from s1_agents s1
    where s1.org_id = ${orgId} and s1.device_id = ${devices.id}
      and ${agentOfActiveIntegration(sql`s1.integration_id`, activeIntegrations.sentinelone)}
  )`;
  const hasHuntressAgent = sql<boolean>`exists (
    select 1 from huntress_agents ha
    where ha.org_id = ${orgId} and ha.device_id = ${devices.id}
      and ${agentOfActiveIntegration(sql`ha.integration_id`, activeIntegrations.huntress)}
  )`;
  const hasEdrEndpoint = edrEndpointProtectedSql(orgId, args.now);
  const protectedByAgent = edrVisible
    ? sql`${hasS1Agent} or ${hasHuntressAgent} or ${hasEdrEndpoint}`
    : sql`${hasS1Agent} or ${hasHuntressAgent}`;
  const protectionOrder = sql`case
    when ${protectedByAgent} then 'protected'
    when ${securityStatus.id} is null then 'unknown'
    when ${securityStatus.realTimeProtection} is null then 'unknown'
    when ${securityStatus.provider} not in ('other', 'unknown')
      and ${securityStatus.realTimeProtection} = true then 'protected'
    else 'unprotected'
  end`;

  const [countRows, rows] = await Promise.all([
    db.select({ count: sql<number>`count(*)::int` })
      .from(devices)
      .where(and(
        eq(devices.orgId, orgId),
        eq(devices.isEphemeral, false),
      )),
    db.select({
      id: devices.id,
      hostname: devices.hostname,
      displayName: devices.displayName,
      provider: securityStatus.provider,
      avProducts: securityStatus.avProducts,
      realTimeProtection: securityStatus.realTimeProtection,
      definitionsDate: securityStatus.definitionsDate,
      encryptionStatus: securityStatus.encryptionStatus,
      firewallEnabled: securityStatus.firewallEnabled,
      securityUpdatedAt: securityStatus.updatedAt,
      hasS1Agent,
      hasHuntressAgent,
      ...(edrVisible
        ? { hasEdrEndpoint, hasEdrLinked: edrEndpointLinkedSql(orgId) }
        : {}),
      pendingCriticalPatches: sql<number>`(
        select count(*)::int
        from device_patches dp
        join patches p on p.id = dp.patch_id
        where dp.org_id = ${orgId}
          and dp.device_id = ${devices.id}
          and dp.status = 'pending'
          and ${effectivePatchSeverityFor(sql`p.source`, sql`p.severity`, sql`dp.reported_severity`)} = 'critical'
      )`,
    })
      .from(devices)
      .leftJoin(securityStatus, and(
        eq(securityStatus.deviceId, devices.id),
        eq(securityStatus.orgId, orgId),
      ))
      .where(and(
        eq(devices.orgId, orgId),
        eq(devices.isEphemeral, false),
      ))
      .orderBy(
        sql`case ${protectionOrder}
          when 'protected' then 1
          else 0 end`,
        asc(sql`coalesce(${devices.displayName}, ${devices.hostname})`),
        asc(devices.id),
      )
      .limit(args.limit)
      .offset(offset),
  ]);

  const data: SecurityDeviceRow[] = rows.map((row) => ({
    id: row.id,
    name: row.displayName ?? row.hostname,
    protection: classifyDeviceProtection({
      securityStatus: row.provider
        ? {
            provider: row.provider,
            realTimeProtection: row.realTimeProtection,
          }
        : null,
      hasS1Agent: row.hasS1Agent,
      hasHuntressAgent: row.hasHuntressAgent,
      hasEdrEndpoint: edrVisible && row.hasEdrEndpoint === true,
    }),
    avProducts: [...new Set([
      ...(row.hasS1Agent ? ['SentinelOne'] : []),
      ...(row.hasHuntressAgent ? ['Huntress'] : []),
      // Generic label only: never the provider key, vendor or product name.
      ...(edrVisible && row.hasEdrLinked === true ? [PORTAL_EDR_LABEL] : []),
      ...avProductNames(row.avProducts),
      ...(row.provider && row.provider !== 'other' && row.provider !== 'unknown'
        ? [prettySecurityProvider(row.provider)]
        : []),
    ])],
    realTimeProtection: row.realTimeProtection,
    definitionsAgeDays: row.definitionsDate
      ? Math.floor(
          (args.now.getTime() - row.definitionsDate.getTime()) / 86_400_000,
        )
      : null,
    encryption: row.securityUpdatedAt ? row.encryptionStatus : null,
    firewall: row.securityUpdatedAt ? row.firewallEnabled : null,
    pendingCriticalPatches: Number(row.pendingCriticalPatches ?? 0),
    observedAt: row.securityUpdatedAt?.toISOString() ?? null,
  }));
  const total = Number(countRows[0]?.count ?? 0);

  return {
    dataStatus: total > 0 ? 'ok' : 'no_data',
    asOf: args.now.toISOString(),
    timezone: args.timezone,
    data,
    pagination: {
      page: args.page,
      limit: args.limit,
      total,
    },
  };
}
