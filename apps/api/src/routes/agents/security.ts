import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { eq } from 'drizzle-orm';
import { db, runAfterDbContextCommit, withDbAccessContext } from '../../db';
import { devices, securityStatus } from '../../db/schema';
import { ownDeviceRowChangedHands, updateOwnDeviceRow } from '../../services/agentOwnDeviceRow';
import { staleAgentCredentialRejection } from '../../middleware/agentAuthRejection';
import { writeAuditEvent } from '../../services/auditEvents';
import { appearedRemoteTools } from '../../services/remoteToolAlerts/knownTools';
import { raiseRemoteToolAppearedAlerts } from '../../services/remoteToolAlerts/alerts';
import { recordAgentIngestSubmission } from '../metrics';
import { securityStatusIngestSchema, managementPostureIngestSchema } from './schemas';
import { upsertSecurityStatusForDevice } from './helpers';
import { defenderDetectionsIngestSchema, upsertDefenderDetections } from '../../services/defenderDetections';
import { requireAgentRole } from '../../middleware/requireAgentRole';
import { agentOrgDbContext } from '../../middleware/agentOrgDbContext';

type Change = { field: string; before: unknown; after: unknown };

/** Order-insensitive, key-sorted JSON for comparing posture fragments. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).sort().join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * #4340 — which parts of a management posture genuinely changed. The agent
 * re-scans every 15 minutes and stamps `collectedAt` / `scanDurationMs` /
 * collection `errors` on each scan, so those are ignored; detections are
 * compared order-insensitively per category. Returns `identity` and/or
 * `categories.<name>`; a device with no stored posture yields every present
 * part.
 */
export function managementPostureChanges(before: unknown, after: unknown): string[] {
  const prev = (before && typeof before === 'object' ? before : {}) as {
    identity?: unknown;
    categories?: Record<string, unknown>;
  };
  const next = (after && typeof after === 'object' ? after : {}) as typeof prev;
  const changed: string[] = [];
  if (canonicalJson(prev.identity) !== canonicalJson(next.identity)) {
    changed.push('identity');
  }
  const categoryNames = new Set([
    ...Object.keys(prev.categories ?? {}),
    ...Object.keys(next.categories ?? {}),
  ]);
  for (const name of [...categoryNames].sort()) {
    // An absent category and an empty one both mean "nothing detected".
    const a = prev.categories?.[name] ?? [];
    const b = next.categories?.[name] ?? [];
    if (canonicalJson(a) !== canonicalJson(b)) changed.push(`categories.${name}`);
  }
  return changed;
}

/** A failed management-posture write, carried out of the route's DB context (#13612). */
class ManagementPostureWriteError extends Error {
  constructor(readonly deviceId: string, cause: unknown) {
    super('management posture write failed', { cause });
    this.name = 'ManagementPostureWriteError';
  }
}

export const agentSecurityRoutes = new Hono();
// Security + management-posture ingest is the main agent's job; reject
// watchdog-role tokens so a weaker credential can't falsify operator-facing
// security/compliance posture for the device (F3).
agentSecurityRoutes.use('*', requireAgentRole);

agentSecurityRoutes.put('/:id/security/status', zValidator('json', securityStatusIngestSchema), async (c) => {
  const agentId = c.req.param('id');
  const payload = c.req.valid('json');
  const agent = c.get('agent');

  // Self-managed (#13612): one short org-scoped context around the device
  // read, the previous-status read and the upsert. The audit row is written
  // after it has committed.
  const result = await withDbAccessContext(agentOrgDbContext(agent), async () => {
    const [device] = await db
      .select({ id: devices.id, orgId: devices.orgId })
      .from(devices)
      .where(eq(devices.agentId, agentId))
      .limit(1);

    if (!device) {
      return null;
    }

    // #4340 — the security_status row is overwritten in place, so the audit is
    // the only history of provider / threat-count transitions. But a per-submit
    // audit was ~11% of audit_logs; record it only when one of them CHANGED
    // (including the first report for a device). Read-then-write, so two
    // concurrent submits for one device can at worst double- or under-report a
    // single transition; the agent serializes these submits in practice.
    try {
      const [previous] = await db
        .select({ provider: securityStatus.provider, threatCount: securityStatus.threatCount })
        .from(securityStatus)
        .where(eq(securityStatus.deviceId, device.id))
        .limit(1);
      const written = await upsertSecurityStatusForDevice(device.id, device.orgId, payload);
      return { device, previous, written };
    } catch (err) {
      recordAgentIngestSubmission('security_status', 'failed');
      throw err;
    }
  });

  if (!result) {
    return c.json({ error: 'Device not found' }, 404);
  }
  const { device, previous, written } = result;
  recordAgentIngestSubmission('security_status', 'success');

  const changes: Change[] = [];
  if ((previous?.provider ?? null) !== written.provider) {
    changes.push({ field: 'provider', before: previous?.provider ?? null, after: written.provider });
  }
  if ((previous?.threatCount ?? null) !== written.threatCount) {
    changes.push({ field: 'threatCount', before: previous?.threatCount ?? null, after: written.threatCount });
  }
  if (changes.length > 0) {
    writeAuditEvent(c, {
      orgId: agent?.orgId ?? device.orgId,
      actorType: 'agent',
      actorId: agent?.agentId ?? agentId,
      action: 'agent.security_status.submit',
      resourceType: 'device',
      resourceId: device.id,
      details: {
        provider: written.provider,
        threatCount: written.threatCount,
        changes,
      },
    });
  }
  return c.json({ success: true });
});

// #3695 — Defender's own detection list, sent whole when it changed.
agentSecurityRoutes.put('/:id/security/detections', zValidator('json', defenderDetectionsIngestSchema), async (c) => {
  const agentId = c.req.param('id');
  const { detections } = c.req.valid('json');
  const agent = c.get('agent');

  // Self-managed like security/status: one short org-scoped context, the audit
  // row after it has committed.
  const result = await withDbAccessContext(agentOrgDbContext(agent), async () => {
    const [device] = await db
      .select({ id: devices.id, orgId: devices.orgId })
      .from(devices)
      .where(eq(devices.agentId, agentId))
      .limit(1);
    if (!device) return null;
    return { device, changed: await upsertDefenderDetections(device, detections) };
  });

  if (!result) {
    return c.json({ error: 'Device not found' }, 404);
  }
  const { device, changed } = result;
  if (changed > 0) {
    writeAuditEvent(c, {
      orgId: agent?.orgId ?? device.orgId,
      actorType: 'agent',
      actorId: agent?.agentId ?? agentId,
      action: 'agent.security_detections.submit',
      resourceType: 'device',
      resourceId: device.id,
      details: { provider: 'windows_defender', reported: detections.length, changed },
    });
  }
  return c.json({ success: true });
});

agentSecurityRoutes.put('/:id/management/posture', zValidator('json', managementPostureIngestSchema), async (c) => {
  const agentId = c.req.param('id');
  const payload = c.req.valid('json');
  const agent = c.get('agent');

  // Self-managed (#13612): one short org-scoped context around the device
  // read and the bound write. The audit row is written after it has
  // committed; the remote-tool alerts are registered inside it so they run
  // only if it commits. A failed write leaves the transaction aborted, so it
  // is rethrown (tagged) and answered outside the context, after the rollback.
  type PostureOutcome =
    | { kind: 'written'; device: { id: string; orgId: string; managementPosture: unknown } }
    | { kind: 'device_missing' }
    | { kind: 'stale_caller' };
  let outcome: PostureOutcome;
  try {
    outcome = await withDbAccessContext(agentOrgDbContext(agent), async (): Promise<PostureOutcome> => {
      const [device] = await db
        .select({ id: devices.id, orgId: devices.orgId, managementPosture: devices.managementPosture })
        .from(devices)
        .where(eq(devices.agentId, agentId))
        .limit(1);

      if (!device) {
        return { kind: 'device_missing' };
      }

      const identity = { deviceId: device.id, agentId };
      let written: { id: string }[];
      try {
        // #8318 §6.4: the row was read by the authenticated agent_id (`:id`);
        // the write is bound to the same identity through updateOwnDeviceRow.
        written = await updateOwnDeviceRow(db, identity, {
          managementPosture: payload,
          updatedAt: new Date(),
        });
      } catch (err) {
        throw new ManagementPostureWriteError(device.id, err);
      }
      // 0 rows: nothing persisted, so no success metric and no audit. The row
      // either changed hands after the read above (a reattach confirm or an
      // in-place re-enroll: the stale-credential 401 the beats give) or vanished
      // (the same answer as a row the read did not find).
      if (written.length === 0) {
        if (await ownDeviceRowChangedHands(db, identity)) {
          console.warn('[agents] stale management posture submit: the device row changed hands after auth; refusing it', identity);
          return { kind: 'stale_caller' };
        }
        return { kind: 'device_missing' };
      }

      // #11306 — a remote access / RMM tool the previous scan did not have alerts
      // the partner. A device's first posture is the baseline and raises nothing.
      // Raised after this context commits, so the alert path never holds a
      // second pooled connection while this one is open (#1105) and never fires
      // for a posture that rolled back. It never throws.
      const appeared = appearedRemoteTools(device.managementPosture, payload);
      if (appeared.length > 0) {
        const target = { deviceId: device.id, orgId: device.orgId, detectedAt: payload.collectedAt, tools: appeared };
        runAfterDbContextCommit('management-posture.remote-tool-alerts', () => raiseRemoteToolAppearedAlerts(target));
      }
      return { kind: 'written', device };
    });
  } catch (err) {
    if (!(err instanceof ManagementPostureWriteError)) throw err;
    console.error('[agents] management posture DB update failed:', { agentId, deviceId: err.deviceId, error: err.cause });
    recordAgentIngestSubmission('management_posture', 'failed');
    return c.json({ error: 'Failed to save management posture' }, 500);
  }

  if (outcome.kind === 'stale_caller') {
    throw staleAgentCredentialRejection();
  }
  if (outcome.kind === 'device_missing') {
    return c.json({ error: 'Device not found' }, 404);
  }
  const { device } = outcome;
  recordAgentIngestSubmission('management_posture', 'success');

  // #4340 — devices.management_posture is overwritten on every 15-minute scan,
  // so audit only a scan that changed what is detected (or the identity join).
  const changed = managementPostureChanges(device.managementPosture, payload);
  if (changed.length > 0) {
    try {
      writeAuditEvent(c, {
        orgId: agent?.orgId ?? device.orgId,
        actorType: 'agent',
        actorId: agent?.agentId ?? agentId,
        action: 'agent.management_posture.submit',
        resourceType: 'device',
        resourceId: device.id,
        details: { changed },
      });
    } catch (auditErr) {
      console.error('[agents] audit event write failed for posture submit:', auditErr);
    }
  }

  return c.json({ success: true });
});
