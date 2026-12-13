/**
 * Named page fields of `POST /devices/query` (feature #13852, contract C2):
 * each projection adds one lateral join (one row per device), its values under
 * `projections.<name>`, and optionally sort keys and filter fields for the
 * request that includes it. The registry is empty until the first projection
 * wave; an `include` naming anything else is a 400.
 */
import type { SQL } from 'drizzle-orm';
import type { z } from 'zod';

export interface DeviceListProjection {
  name: string;
  argsSchema: z.ZodTypeAny;
  /** `LEFT JOIN LATERAL ... ON true`, one row per device. */
  lateral(args: unknown): SQL;
  /** Becomes `projections.<name>`. */
  select: Record<string, SQL>;
  /** Join the sort whitelist for this request. */
  sortKeys?: Record<string, SQL>;
  filterFields?: Record<string, { deviceReported: boolean; compile(op: string, value: unknown): SQL }>;
}

export const DEVICE_LIST_PROJECTIONS: Readonly<Record<string, DeviceListProjection>> = Object.freeze({});
