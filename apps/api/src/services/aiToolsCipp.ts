/**
 * CIPP deep-data AI tools.
 *
 * The CIPP sync already lands Microsoft 365 groups, licenses, devices and MFA
 * state in Breeze's own database every sync interval, so these tools read that
 * local copy instead of calling Graph or the CIPP API. That is the whole
 * point: the data is already here, it is cheap to read, and it answers for
 * customers whose Graph connection is dark.
 *
 * Registered into the shared `aiTools` map via `registerCippTools(aiTools)`,
 * called from aiTools.ts alongside registerM365Tools. Domain is `integrations`
 * to match the m365_query_* family, so tool search and MCP grouping treat them
 * as one family.
 *
 * Every handler is read-only, org-scoped through withAuthDbAccessContext (the
 * CIPP deep tables carry RLS), and returns a fenced JSON payload: display names
 * and descriptions are chosen in the customer's CIPP tenant, so they are
 * untrusted text like the Graph payloads in aiToolsM365.ts.
 */

import { sql } from 'drizzle-orm';
import { db } from '../db';
import { withAuthDbAccessContext, type AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { sanitizeUntrustedToolValue } from './aiInputSanitizer';

type CippQueryHandler = (input: Record<string, unknown>, auth: AuthContext) => Promise<string>;

/** Wrap handler in try-catch so DB/runtime errors return JSON instead of crashing.
 *  Local convention copied from aiToolsM365.ts. */
function safeHandler(toolName: string, fn: CippQueryHandler): CippQueryHandler {
  return async (input, auth) => {
    try {
      return await fn(input, auth);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      console.error(`[cipp:${toolName}] ${err?.constructor?.name ?? 'Error'}:`, message, err);
      return JSON.stringify({ error: 'Operation failed. Check server logs for details.' });
    }
  };
}

/** Clamp a caller-supplied limit into [1, max], falling back to `fallback`. */
function clampLimit(value: unknown, fallback: number, max: number): number {
  return Math.min(Math.max(1, Number(value) || fallback), max);
}

function inputOrgId(input: Record<string, unknown>): string | undefined {
  return typeof input.orgId === 'string' ? input.orgId : undefined;
}

const orgIdProperty = {
  type: 'string' as const,
  description: 'Organization id; required only when the session spans multiple organizations.',
};

/** Register the four CIPP deep-data read tools into the shared aiTools map. */
export function registerCippTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // 1. cipp_query_groups
  // ============================================
  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'CIPP-synced Microsoft 365 groups: list groups, types and membership rules for a customer',
    definition: {
      name: 'cipp_query_groups',
      description: 'List Microsoft 365 groups captured by the CIPP sync for one customer: display name, description, group types, visibility and membership rule. Reads Breeze\'s local CIPP copy, refreshed on each sync; not a live Graph call. Returns up to the requested limit.',
      input_schema: {
        type: 'object' as const,
        properties: {
          search: { type: 'string', description: 'Search term matched against display name or description' },
          limit: { type: 'number', description: 'Max results (default 50, max 200)' },
          orgId: orgIdProperty,
        },
        required: [],
      },
    },
    handler: safeHandler('cipp_query_groups', async (input, auth) => {
      const orgId = inputOrgId(input) ?? auth.orgId;
      const limit = clampLimit(input.limit, 50, 200);
      const search = typeof input.search === 'string' && input.search ? input.search : null;
      const rows = await withAuthDbAccessContext(auth, () => db.execute(
        search
          ? sql`SELECT group_id, display_name, description, group_types, visibility, membership_rule, synced_at
                FROM cipp_groups WHERE org_id = ${orgId} AND (display_name ILIKE ${`%${search}%`} OR description ILIKE ${`%${search}%`})
                ORDER BY display_name LIMIT ${limit}`
          : sql`SELECT group_id, display_name, description, group_types, visibility, membership_rule, synced_at
                FROM cipp_groups WHERE org_id = ${orgId} ORDER BY display_name LIMIT ${limit}`,
      ));
      const items = sanitizeUntrustedToolValue(rows);
      return JSON.stringify({
        items,
        truncated: Array.isArray(items) && items.length >= limit,
        ...(Array.isArray(items) && items.length >= limit ? { note: 'Result capped; narrow the query for more.' } : {}),
      });
    }),
  });

  // ============================================
  // 2. cipp_query_licenses
  // ============================================
  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'CIPP-synced Microsoft 365 licenses: SKU inventory, seats consumed, available and prepaid',
    definition: {
      name: 'cipp_query_licenses',
      description: 'List Microsoft 365 licenses captured by the CIPP sync for one customer: SKU, part number, seats consumed, available, warning threshold, prepaid units and state. Reads Breeze\'s local CIPP copy, refreshed on each sync; not a live Graph call.',
      input_schema: {
        type: 'object' as const,
        properties: {
          search: { type: 'string', description: 'Search term matched against SKU or part number' },
          limit: { type: 'number', description: 'Max results (default 50, max 200)' },
          orgId: orgIdProperty,
        },
        required: [],
      },
    },
    handler: safeHandler('cipp_query_licenses', async (input, auth) => {
      const orgId = inputOrgId(input) ?? auth.orgId;
      const limit = clampLimit(input.limit, 50, 200);
      const search = typeof input.search === 'string' && input.search ? input.search : null;
      const rows = await withAuthDbAccessContext(auth, () => db.execute(
        search
          ? sql`SELECT sku, sku_part_number, consumed, available, warning, prepaid, state, synced_at
                FROM cipp_licenses WHERE org_id = ${orgId} AND (sku ILIKE ${`%${search}%`} OR sku_part_number ILIKE ${`%${search}%`})
                ORDER BY sku LIMIT ${limit}`
          : sql`SELECT sku, sku_part_number, consumed, available, warning, prepaid, state, synced_at
                FROM cipp_licenses WHERE org_id = ${orgId} ORDER BY sku LIMIT ${limit}`,
      ));
      const items = sanitizeUntrustedToolValue(rows);
      return JSON.stringify({
        items,
        truncated: Array.isArray(items) && items.length >= limit,
        ...(Array.isArray(items) && items.length >= limit ? { note: 'Result capped; narrow the query for more.' } : {}),
      });
    }),
  });

  // ============================================
  // 3. cipp_query_devices
  // ============================================
  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'CIPP-synced Intune devices: inventory, compliance state, OS and enrollment for a customer',
    definition: {
      name: 'cipp_query_devices',
      description: 'List Intune-managed devices captured by the CIPP sync for one customer: display name, trust type, compliance state, operating system, OS version, model, manufacturer and enrollment state. Reads Breeze\'s local CIPP copy, refreshed on each sync; not a live Graph call.',
      input_schema: {
        type: 'object' as const,
        properties: {
          search: { type: 'string', description: 'Search term matched against display name or device id' },
          complianceState: { type: 'string', description: 'Filter to a compliance state, e.g. compliant or noncompliant' },
          limit: { type: 'number', description: 'Max results (default 50, max 200)' },
          orgId: orgIdProperty,
        },
        required: [],
      },
    },
    handler: safeHandler('cipp_query_devices', async (input, auth) => {
      const orgId = inputOrgId(input) ?? auth.orgId;
      const limit = clampLimit(input.limit, 50, 200);
      const search = typeof input.search === 'string' && input.search ? input.search : null;
      const compliance = typeof input.complianceState === 'string' && input.complianceState ? input.complianceState : null;
      const rows = await withAuthDbAccessContext(auth, () => db.execute(
        sql`SELECT device_id, display_name, trust_type, compliance_state, operating_system, os_version,
                   model, manufacturer, enrollment_state, enrollment_date, synced_at
            FROM cipp_devices
            WHERE org_id = ${orgId}
              ${search ? sql`AND (display_name ILIKE ${`%${search}%`} OR device_id ILIKE ${`%${search}%`})` : sql``}
              ${compliance ? sql`AND compliance_state = ${compliance}` : sql``}
            ORDER BY display_name LIMIT ${limit}`,
      ));
      const items = sanitizeUntrustedToolValue(rows);
      return JSON.stringify({
        items,
        truncated: Array.isArray(items) && items.length >= limit,
        ...(Array.isArray(items) && items.length >= limit ? { note: 'Result capped; narrow the query for more.' } : {}),
      });
    }),
  });

  // ============================================
  // 4. cipp_query_mfa
  // ============================================
  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'CIPP-synced MFA state: which customer users have MFA registered, admin flags and methods',
    definition: {
      name: 'cipp_query_mfa',
      description: 'List Microsoft 365 users and their MFA state captured by the CIPP sync for one customer: UPN, display name, whether MFA is enabled, admin flag and registered methods. Reads Breeze\'s local CIPP copy, refreshed on each sync; not a live Graph call.',
      input_schema: {
        type: 'object' as const,
        properties: {
          search: { type: 'string', description: 'Search term matched against UPN or display name' },
          mfaEnabled: { type: 'boolean', description: 'Filter to MFA-enabled or MFA-disabled users' },
          adminsOnly: { type: 'boolean', description: 'Limit to users flagged as admin' },
          limit: { type: 'number', description: 'Max results (default 50, max 200)' },
          orgId: orgIdProperty,
        },
        required: [],
      },
    },
    handler: safeHandler('cipp_query_mfa', async (input, auth) => {
      const orgId = inputOrgId(input) ?? auth.orgId;
      const limit = clampLimit(input.limit, 50, 200);
      const search = typeof input.search === 'string' && input.search ? input.search : null;
      const mfaEnabled = typeof input.mfaEnabled === 'boolean' ? input.mfaEnabled : null;
      const adminsOnly = input.adminsOnly === true;
      const rows = await withAuthDbAccessContext(auth, () => db.execute(
        sql`SELECT upn, display_name, mfa_enabled, is_admin, methods, synced_at
            FROM cipp_mfa
            WHERE org_id = ${orgId}
              ${search ? sql`AND (upn ILIKE ${`%${search}%`} OR display_name ILIKE ${`%${search}%`})` : sql``}
              ${mfaEnabled !== null ? sql`AND mfa_enabled = ${mfaEnabled}` : sql``}
              ${adminsOnly ? sql`AND is_admin = true` : sql``}
            ORDER BY upn LIMIT ${limit}`,
      ));
      const items = sanitizeUntrustedToolValue(rows);
      return JSON.stringify({
        items,
        truncated: Array.isArray(items) && items.length >= limit,
        ...(Array.isArray(items) && items.length >= limit ? { note: 'Result capped; narrow the query for more.' } : {}),
      });
    }),
  });
}