/**
 * The device-then-org order of the daily ingest budgets (services/ingestQuota.ts)
 * for an agent ingest lane that checks both scopes.
 *
 * The device budget is decided first. A batch the device's own budget refuses
 * is dropped without touching the org budget, so one device past its own
 * budget cannot use up the budget every other device of its org shares. Only
 * a batch the device budget admits is charged to the org.
 *
 * Kept apart from ingestQuota.ts so the per-scope primitive stays the one
 * place that talks to Redis.
 */
import type { Redis } from 'ioredis';
import { checkAndConsumeIngestQuota, type IngestQuotaResult } from './ingestQuota';

export interface IngestQuotaLimits {
  maxRows: number;
  maxBytes: number;
}

export interface DeviceThenOrgIngestQuotaResult {
  /** True when both scopes admitted the batch. */
  allowed: boolean;
  device: IngestQuotaResult;
  /** Null when the device budget refused the batch and the org was not charged. */
  org: IngestQuotaResult | null;
}

export async function checkAndConsumeDeviceThenOrgIngestQuota(params: {
  redis: Redis | null;
  prefix: string;
  deviceId: string;
  orgId: string;
  rows: number;
  bytes: number;
  device: IngestQuotaLimits;
  org: IngestQuotaLimits;
  now?: Date;
}): Promise<DeviceThenOrgIngestQuotaResult> {
  const { redis, prefix, rows, bytes, now } = params;
  const device = await checkAndConsumeIngestQuota({
    redis,
    prefix,
    scope: 'device',
    id: params.deviceId,
    rows,
    bytes,
    maxRows: params.device.maxRows,
    maxBytes: params.device.maxBytes,
    now,
  });
  if (!device.allowed) {
    return { allowed: false, device, org: null };
  }
  const org = await checkAndConsumeIngestQuota({
    redis,
    prefix,
    scope: 'org',
    id: params.orgId,
    rows,
    bytes,
    maxRows: params.org.maxRows,
    maxBytes: params.org.maxBytes,
    now,
  });
  return { allowed: org.allowed, device, org };
}
