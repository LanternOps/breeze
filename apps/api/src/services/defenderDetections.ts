/**
 * Local Microsoft Defender detections (#3695).
 *
 * The Windows agent reads Defender's own detection list and submits it whole
 * when it changed. Rows go to `security_threats` with provider
 * `windows_defender`, so they appear on the Threats page and, through the feed
 * leg in routes/incidents.helpers.ts, on the Incidents page.
 *
 * The row id is derived from the device and Defender's DetectionID. A repeated
 * report finds its own row again, and the device id in the hash keeps one
 * device from ever naming another device's row.
 */
import { createHash } from 'node:crypto';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { db } from '../db';
import { securityThreats } from '../db/schema';
import { redactSecretsDeep } from './secretRedaction';

export const DEFENDER_THREAT_PROVIDER = 'windows_defender' as const;
export const DEFENDER_DETECTIONS_MAX = 100;
const RESOURCES_MAX = 10;

// Truncated, never refused: one long path must not lose the whole report.
const text = (max: number) => z.string().transform((v) => v.slice(0, max)).optional();

export const defenderDetectionsIngestSchema = z.object({
  detections: z.array(z.object({
    detectionId: z.string().min(1).max(100),
    threatId: text(40),
    threatName: text(200),
    severityId: z.number().int().optional(),
    categoryId: z.number().int().optional(),
    statusId: z.number().int().optional(),
    initialDetectionTime: text(40),
    statusChangedTime: text(40),
    // Cut to the column after redaction, which can make the text longer.
    processName: text(1024),
    resources: z.array(z.string().transform((v) => v.slice(0, 1024)))
      .transform((v) => v.slice(0, RESOURCES_MAX)).optional(),
  })).max(DEFENDER_DETECTIONS_MAX),
});

export type DefenderDetection = z.infer<typeof defenderDetectionsIngestSchema>['detections'][number];
type ThreatInsert = typeof securityThreats.$inferInsert;

export function defenderThreatRowId(deviceId: string, detectionId: string): string {
  const hex = createHash('sha256')
    .update(`${deviceId.toLowerCase()}|${DEFENDER_THREAT_PROVIDER}|${detectionId.toLowerCase()}`)
    .digest('hex');
  // RFC 9562 version 8 (custom) with the RFC variant bits.
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Microsoft documents 4 as Severe, but Defender reports Severe as 5 (and High
 * as 4), as its own AMSI sample output shows. 4 is therefore read as High.
 */
export function defenderSeverity(id: number | undefined): ThreatInsert['severity'] {
  if (id === 5) return 'critical';
  if (id === 3 || id === 4) return 'high';
  if (id === 1) return 'low';
  return 'medium';
}

/** MPTHREAT_STATUS. Every code from 102 on is a failed or abandoned action. */
export function defenderStatus(id: number | undefined): { status: ThreatInsert['status']; label: string } {
  switch (id) {
    case 2: return { status: 'removed', label: 'cleaned' };
    case 3: return { status: 'quarantined', label: 'quarantined' };
    case 4: return { status: 'removed', label: 'removed' };
    case 5: return { status: 'allowed', label: 'allowed' };
    case 6: return { status: 'removed', label: 'blocked' };
    default:
      return id !== undefined && id >= 102 && id <= 107
        ? { status: 'failed', label: 'action failed' }
        : { status: 'detected', label: 'detected' };
  }
}

function threatTypeOf(name: string): string {
  const prefix = name.split(':', 1)[0]!.toLowerCase();
  if (prefix.startsWith('pua')) return 'pup';
  if (prefix.startsWith('ransom')) return 'ransomware';
  if (prefix.startsWith('trojan')) return 'trojan';
  if (prefix.startsWith('spyware')) return 'spyware';
  return 'malware';
}

/**
 * Resources look like `file:_C:\path\x.exe`. Quarantine and Remove act on this
 * path, so an archive (`containerfile:_`) is not one: that would act on every file
 * in it. Neither is a file inside an archive (`file:_C:\a.zip->x.exe`). Both stay
 * in `details.resources`.
 */
function filePathOf(resources: string[]): string | null {
  for (const resource of resources) {
    const match = /^file:_(.+)$/i.exec(resource);
    if (match && !match[1]!.includes('->')) return match[1]!;
  }
  return null;
}

/** An agent-reported time; a missing, unreadable or future one becomes `now`. */
function reportedTime(value: string | undefined, now: Date): Date {
  const at = value ? new Date(value) : now;
  return Number.isNaN(at.getTime()) || at > now ? now : at;
}

export function toDefenderThreatRow(
  device: { id: string; orgId: string },
  detection: DefenderDetection,
  now: Date,
): ThreatInsert {
  const { status, label } = defenderStatus(detection.statusId);
  const threatName = detection.threatName?.trim() || 'Unknown threat';
  const detectedAt = reportedTime(detection.initialDetectionTime, now);
  const statusChangedAt = detection.statusChangedTime ? reportedTime(detection.statusChangedTime, now) : detectedAt;
  const resources = redactSecretsDeep(detection.resources ?? []) as string[];
  return {
    id: defenderThreatRowId(device.id, detection.detectionId),
    deviceId: device.id,
    orgId: device.orgId,
    provider: DEFENDER_THREAT_PROVIDER,
    threatName,
    threatType: threatTypeOf(threatName),
    severity: defenderSeverity(detection.severityId),
    status,
    filePath: filePathOf(resources),
    processName: detection.processName ? String(redactSecretsDeep(detection.processName)).slice(0, 200) : null,
    detectedAt,
    // As for Breeze's own threats: a quarantined file is not resolved.
    resolvedAt: status === 'removed' || status === 'allowed' ? statusChangedAt : null,
    resolvedBy: status === 'removed' || status === 'allowed' ? 'defender' : null,
    details: {
      detectionId: detection.detectionId,
      threatId: detection.threatId ?? null,
      categoryId: detection.categoryId ?? null,
      defenderStatusId: detection.statusId ?? null,
      defenderStatus: label,
      statusChangedAt: statusChangedAt.toISOString(),
      // As Defender sent it: `statusChangedAt` is the server's time when the device clock runs ahead.
      defenderStatusTime: detection.statusChangedTime ?? detection.initialDetectionTime ?? null,
      resources,
    },
  };
}

/**
 * Must run in the reporting agent's org context. Returns the number of rows
 * that were added or changed. A stored row changes only when Defender reports
 * a later status change, so a repeated report never undoes an action that a
 * technician took on the threat in Breeze. While Breeze holds the file in its own
 * quarantine, the status and the path stay as they are: Restore needs both.
 */
export async function upsertDefenderDetections(
  device: { id: string; orgId: string },
  detections: DefenderDetection[],
  now = new Date(),
): Promise<number> {
  const rows = new Map<string, ThreatInsert>();
  const changedAt = (row: ThreatInsert) => (row.details as { statusChangedAt: string }).statusChangedAt;
  for (const detection of detections) {
    const row = toDefenderThreatRow(device, detection, now);
    const seen = rows.get(row.id!);
    if (!seen || changedAt(seen) < changedAt(row)) rows.set(row.id!, row);
  }
  if (rows.size === 0) return 0;

  const stored = securityThreats.details;
  const unlessHeldByBreeze = (column: AnyPgColumn, reported: SQL) =>
    sql`CASE WHEN ${stored}->>'quarantinedTo' IS NOT NULL THEN ${column} ELSE ${reported} END`;

  const written = await db
    .insert(securityThreats)
    .values([...rows.values()])
    .onConflictDoUpdate({
      target: securityThreats.id,
      set: {
        threatName: sql`excluded.threat_name`,
        threatType: sql`excluded.threat_type`,
        severity: sql`excluded.severity`,
        status: unlessHeldByBreeze(securityThreats.status, sql`excluded.status`),
        filePath: unlessHeldByBreeze(securityThreats.filePath, sql`excluded.file_path`),
        processName: sql`excluded.process_name`,
        resolvedAt: unlessHeldByBreeze(securityThreats.resolvedAt, sql`excluded.resolved_at`),
        resolvedBy: unlessHeldByBreeze(securityThreats.resolvedBy, sql`excluded.resolved_by`),
        details: sql`COALESCE(${securityThreats.details}, '{}'::jsonb) || excluded.details`,
      },
      // ISO 8601 in UTC with fixed width: text order is time order.
      setWhere: and(
        eq(securityThreats.deviceId, device.id),
        sql`COALESCE(${securityThreats.details}->>'statusChangedAt', '') < excluded.details->>'statusChangedAt'`,
        // A time ahead of the server is stored as `now`, so it is later on every upload.
        sql`(${stored}->>'defenderStatusId' IS DISTINCT FROM excluded.details->>'defenderStatusId'
          OR ${stored}->>'defenderStatusTime' IS DISTINCT FROM excluded.details->>'defenderStatusTime')`,
      ),
    })
    .returning({ id: securityThreats.id });
  return written.length;
}
