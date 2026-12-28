import { eq } from 'drizzle-orm';
import { db } from '../db';
import { clientAiOrgPolicies } from '../db/schema/clientAi';

/**
 * Per-org policy for Breeze AI for Office (spec §7).
 *
 * One row per org in client_ai_org_policies; ABSENCE of a row means
 * "disabled, defaults" — defaultClientAiPolicy() materialises that so callers
 * never branch on null. Deliberately separate from the technician AI budget
 * knobs so the two products never interfere.
 *
 * Callers must already be inside a DB access context that can see the org's
 * row (request path: clientAiAuthMiddleware / authMiddleware; pre-auth
 * exchange path: withSystemDbAccessContext).
 */

/** A jsonb value as read; anything but a valid config object blocks in applyDlp. */
export type StoredDlpConfig = Record<string, unknown> | unknown[] | string | number | boolean;

export interface ClientAiOrgPolicy {
  orgId: string;
  enabled: boolean;
  userAccess: 'all' | 'selected';
  /** portal_users UUIDs permitted when userAccess === 'selected'. */
  selectedUserIds: string[];
  allowedProviders: string[];
  writeMode: 'readwrite' | 'readonly';
  /**
   * Workbook-write approval policy (spec §7). 'ask' = the end user approves
   * every write in the pane (current behaviour). 'allow_auto' = the org permits
   * the end user to flip the pane into auto-apply. DEFAULT (and the
   * default-deny fallback) is always 'ask'. This is a CLIENT-enforced policy:
   * the server reports it (session create, session history, each message's
   * 202 and each tool_request) and the pane honours it, switching Auto-apply
   * off whenever it sees anything but 'allow_auto'. The server does not refuse
   * a write under 'ask'; only writeMode 'readonly' is enforced server-side.
   */
  writeApproval: 'ask' | 'allow_auto';
  /**
   * The stored value, handed to applyDlp as-is. Not coerced to an object here:
   * applyDlp blocks on a stored config it cannot use, and coercing a malformed
   * value to {} would turn it into the defaults and drop the tenant's rules.
   */
  dlpConfig: StoredDlpConfig;
  dailyBudgetCents: number | null;
  monthlyBudgetCents: number | null;
  perUserMessagesPerMinute: number;
  orgMessagesPerHour: number;
  retentionDays: number | null;
  branding: Record<string, unknown>;
}

export function defaultClientAiPolicy(orgId: string): ClientAiOrgPolicy {
  return {
    orgId,
    enabled: false,
    userAccess: 'all',
    selectedUserIds: [],
    allowedProviders: ['anthropic'],
    writeMode: 'readwrite',
    writeApproval: 'ask',
    dlpConfig: {},
    dailyBudgetCents: null,
    monthlyBudgetCents: null,
    perUserMessagesPerMinute: 10,
    orgMessagesPerHour: 500,
    retentionDays: null,
    branding: {},
  };
}

function asStringArray(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
    ? (value as string[])
    : fallback;
}

/** JSON null (or no value) is "no config", which applyDlp reads as the defaults. */
function asStoredDlpConfig(value: unknown): StoredDlpConfig {
  return value === null || value === undefined ? {} : (value as StoredDlpConfig);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export async function getOrgPolicy(orgId: string): Promise<ClientAiOrgPolicy> {
  const [row] = await db
    .select()
    .from(clientAiOrgPolicies)
    .where(eq(clientAiOrgPolicies.orgId, orgId))
    .limit(1);

  if (!row) return defaultClientAiPolicy(orgId);

  const defaults = defaultClientAiPolicy(orgId);
  return {
    orgId,
    enabled: row.enabled === true,
    userAccess: row.userAccess === 'selected' ? 'selected' : 'all',
    selectedUserIds: asStringArray(row.selectedUserIds, defaults.selectedUserIds),
    allowedProviders: asStringArray(row.allowedProviders, defaults.allowedProviders),
    writeMode: row.writeMode === 'readonly' ? 'readonly' : 'readwrite',
    // Default-deny: ONLY the explicit 'allow_auto' opens the door; anything else
    // (legacy null, garbage, an unknown future value) collapses to 'ask'.
    writeApproval: row.writeApproval === 'allow_auto' ? 'allow_auto' : 'ask',
    dlpConfig: asStoredDlpConfig(row.dlpConfig),
    dailyBudgetCents: row.dailyBudgetCents ?? null,
    monthlyBudgetCents: row.monthlyBudgetCents ?? null,
    perUserMessagesPerMinute: row.perUserMessagesPerMinute ?? defaults.perUserMessagesPerMinute,
    orgMessagesPerHour: row.orgMessagesPerHour ?? defaults.orgMessagesPerHour,
    retentionDays: row.retentionDays ?? null,
    branding: asRecord(row.branding),
  };
}

export function isClientUserPermitted(policy: ClientAiOrgPolicy, clientUserId: string): boolean {
  if (policy.userAccess === 'all') return true;
  return policy.selectedUserIds.includes(clientUserId);
}

/** Returns the policy when the product is enabled for the org, else null. */
export async function requireClientAiEnabled(orgId: string): Promise<ClientAiOrgPolicy | null> {
  const policy = await getOrgPolicy(orgId);
  return policy.enabled ? policy : null;
}

/**
 * Client-AI transcript window for one org (#4342 W4): `client_ai_org_policies
 * .retention_days`, read under the CALLER's RLS. NULL, or no row, means keep
 * forever. There is deliberately no partner fallback: the client policy is
 * org-only (Rule 9 table in the W4 plan).
 */
export async function resolveClientTranscriptRetention(orgId: string): Promise<number | null> {
  const [row] = await db
    .select({ retentionDays: clientAiOrgPolicies.retentionDays })
    .from(clientAiOrgPolicies)
    .where(eq(clientAiOrgPolicies.orgId, orgId))
    .limit(1);
  return row?.retentionDays ?? null;
}
