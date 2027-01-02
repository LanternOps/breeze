/**
 * Whose audit trail the record of one AI tool call belongs to.
 *
 * A chat session and a partner-wide MCP connection sit in one organization while they can act
 * on any the caller reaches, so that organization says nothing about the call. The record goes
 * to the organization the call is PROVEN to be about; otherwise to the partner's own trail
 * (`org_id` NULL with `partner_id`, `auditReadScope.ts`), which partner staff read. It is never
 * guessed.
 *
 * Proof, in order:
 *  1. the caller can act in one organization only: an organization login or key, or a session
 *     bound to a device;
 *  2. the organization a released approval was filed in for its target, or an external tool's
 *     call over MCP ran in (`provenOrgId`);
 *  3. what the call names: its devices (all in one organization), the org argument or row that
 *     places an approval (`actionIntents/intentTargetOrg.ts`), and any other org argument.
 *     All that are named must agree, and no other id may be left over, at any depth: an id
 *     nobody looked up can belong to anyone. An external tool's arguments are its vendor's and
 *     name none of our organizations; of a flow's, only `orgId` does.
 *
 * Never throws, and never drops the record: anything unclear goes to the partner.
 */
import { isTenantToolName } from '@breeze/shared/validators';
import type { AuthContext } from '../middleware/auth';
import { isFlowToolName } from './flows/toolNames';
import { captureException } from './sentry';

/** Spread into an audit event. `partnerId` is explicit: most of these writers run outside a request. */
export type AiRecordOwner = { orgId: string } | { orgId: null; partnerId: string | null };

type RecordAuth = Pick<AuthContext, 'scope' | 'orgId' | 'partnerId' | 'accessibleOrgIds' | 'canAccessOrg'>;

/** The one organization this caller can act in, or null when there can be several. */
function onlyOrgOf(auth: RecordAuth): string | null {
  if (!auth.orgId) return null;
  if (auth.scope === 'organization') return auth.orgId;
  const reach = auth.accessibleOrgIds;
  return reach?.length === 1 && reach[0] === auth.orgId ? auth.orgId : null;
}

/** The owner of a record about the session or connection itself, not about a target. */
export function aiSessionRecordOwner(auth: RecordAuth): AiRecordOwner {
  const orgId = onlyOrgOf(auth);
  return orgId ? { orgId } : { orgId: null, partnerId: auth.partnerId ?? null };
}

const ORG_ARGS: readonly string[] = ['orgId', 'org_id'];
const ID_KEY = /(^id$|^ids$|Ids?$|_ids?$|handle$)/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether anything in `value` names an object by id. */
function namesAnId(value: unknown): boolean {
  if (typeof value === 'string') return UUID.test(value.trim());
  if (Array.isArray(value)) return value.some(namesAnId);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, entry]) => entry !== null && entry !== undefined && (ID_KEY.test(key) || namesAnId(entry)));
}

export async function resolveAiRecordOwner(args: {
  auth: RecordAuth;
  toolName: string;
  input: Record<string, unknown>;
  provenOrgId?: string | null;
  /** The org of every device the call names, when the caller has already looked it up. */
  deviceOrgId?: string | null;
}): Promise<AiRecordOwner> {
  const { auth, toolName, input, provenOrgId, deviceOrgId } = args;
  const own = aiSessionRecordOwner(auth);
  if (own.orgId) return own;
  if (provenOrgId) return { orgId: provenOrgId };
  // Flow names first: `flow__x` also parses as an external tool's name (`flows/toolNames.ts`).
  const isFlow = isFlowToolName(toolName);
  if (!isFlow && isTenantToolName(toolName)) return own;
  const orgArgs = isFlow ? ['orgId'] : ORG_ARGS;
  try {
    const [{ deviceArgsFor, resolveIntentDeviceTarget }, { ORG_ARGUMENT_NOT_TARGET, resolveIntentTarget }, { intentRowArgument }] = await Promise.all([
      import('./actionIntents/intentDeviceTarget'),
      import('./actionIntents/intentTargetOrg'),
      import('./actionIntents/intentRowTarget'),
    ]);
    // Leftover ids first: they settle the answer without a read.
    const rowArg = intentRowArgument(toolName, input);
    const lookedUp = new Set([...orgArgs, ...await deviceArgsFor(toolName), ...(rowArg ? [rowArg] : [])]);
    if (namesAnId(Object.fromEntries(Object.entries(input).filter(([arg]) => !lookedUp.has(arg))))) return own;
    // Only the first of several rows is looked up.
    if (rowArg && Array.isArray(input[rowArg]) && input[rowArg].length > 1) return own;

    const named = orgArgs.map((arg) => input[arg]).filter((value): value is string => typeof value === 'string' && value !== '').map((id) => id.toLowerCase());
    const argumentIsTarget = !(toolName in ORG_ARGUMENT_NOT_TARGET);
    const orgIds = new Set<string | null>(argumentIsTarget ? named : []);
    const devices = deviceOrgId ? { kind: 'one' as const, orgId: deviceOrgId } : await resolveIntentDeviceTarget(toolName, input);
    if (devices) orgIds.add(devices.kind === 'one' ? devices.orgId.toLowerCase() : null);
    const target = await resolveIntentTarget(toolName, input);
    if (target) orgIds.add(target.orgId?.toLowerCase() ?? null);
    const [orgId] = orgIds;
    // Such an argument is no proof, but against a device it is a contradiction. A row answers for itself.
    if (!argumentIsTarget && !target && named.some((id) => id !== orgId)) return own;
    return orgIds.size === 1 && orgId && auth.canAccessOrg(orgId) ? { orgId } : own;
  } catch (err) {
    console.error('[AI] Failed to resolve whose record a tool call is; keeping it with the partner:', toolName, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return own;
  }
}
