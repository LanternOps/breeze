/**
 * Agent tool grants W2 (#13236): the agents-list "N ungranted operations to
 * review" badge, computed by the API so the list and the picker agree.
 *
 * For each row, the count is the sum over its chosen-in-full capabilities
 * (`ai_agents.tool_capabilities_chosen`) of the in-ceiling, non-flow mutating
 * operations its `tool_allowlist` does not hold
 * (`ungrantedOperationsByCapability`, the same helper the web picker uses).
 *
 * The ceiling of an organization row is ITS OWN partner's live baseline for
 * its kind — never the caller's partner (planning decision 8): a system caller
 * has no partner of its own, and an organization row's partner is not always
 * the caller's, so keying on the row is the only answer that is right for all.
 * Partner rows have no ceiling.
 *
 * Display only. Nothing here grants anything or is read by the guardrail,
 * admission or release; `tool_allowlist` is the agent's grant.
 */
import { and, inArray, isNull } from 'drizzle-orm';
import { ungrantedOperationsByCapability, type AgentCeilingDto } from '@breeze/shared';
import { db } from '../../db';
import { aiAgents, organizations } from '../../db/schema';
import { buildAgentToolCatalog } from './agentToolCatalog';

export interface UngrantedCountRow {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  kind: string;
  toolAllowlist: unknown;
  toolCapabilitiesChosen: readonly string[];
}

const entriesOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

function countUngranted(row: UngrantedCountRow, ceiling: AgentCeilingDto | null): number {
  const byCapability = ungrantedOperationsByCapability(
    row.toolCapabilitiesChosen,
    entriesOf(row.toolAllowlist),
    buildAgentToolCatalog(),
    ceiling,
  );
  return Object.values(byCapability).reduce((sum, keys) => sum + keys.length, 0);
}

/**
 * `Map<agentId, number | null>`: `null` for an organization row whose partner
 * has no live baseline for the row's kind (the row is inert, there is no
 * ceiling to judge against). A row with nothing chosen is `0` and costs no
 * read. At most two reads for the page, however many rows or partners: the
 * organizations' partners, then those partners' live baselines.
 *
 * Runs in the caller's DB context, like the list route's other loaders. An
 * organization caller reads its partner's baseline through
 * `ai_agents_partner_wide_select`, as `loadPartnerBaselineCeiling` does.
 */
export async function loadUngrantedOperationCounts(
  rows: readonly UngrantedCountRow[],
): Promise<Map<string, number | null>> {
  const counts = new Map<string, number | null>();
  const orgRows: UngrantedCountRow[] = [];
  for (const row of rows) {
    if (row.toolCapabilitiesChosen.length === 0) counts.set(row.id, 0);
    else if (row.orgId === null) counts.set(row.id, countUngranted(row, null));
    else orgRows.push(row);
  }
  if (orgRows.length === 0) return counts;

  const orgIds = [...new Set(orgRows.map((r) => r.orgId as string))];
  const orgPartners = await db
    .select({ id: organizations.id, partnerId: organizations.partnerId })
    .from(organizations)
    .where(inArray(organizations.id, orgIds));
  const partnerOfOrg = new Map(orgPartners.map((o) => [o.id, o.partnerId]));

  const partnerIds = [...new Set(orgPartners.map((o) => o.partnerId).filter((p): p is string => p !== null))];
  const baselines = partnerIds.length === 0
    ? []
    : await db
      .select({ partnerId: aiAgents.partnerId, kind: aiAgents.kind, toolAllowlist: aiAgents.toolAllowlist })
      .from(aiAgents)
      .where(and(inArray(aiAgents.partnerId, partnerIds), isNull(aiAgents.orgId), isNull(aiAgents.disabledAt)));
  // One live baseline per (partner, kind): `ai_agents_partner_kind_uq`.
  const ceilingOf = new Map<string, AgentCeilingDto>();
  for (const b of baselines) {
    ceilingOf.set(`${b.partnerId}\u0000${b.kind}`, {
      toolAllowlist: entriesOf(b.toolAllowlist),
      supervisedActionKeys: [],
      scriptIds: [],
    });
  }

  for (const row of orgRows) {
    const partnerId = partnerOfOrg.get(row.orgId as string) ?? null;
    const ceiling = partnerId === null ? undefined : ceilingOf.get(`${partnerId}\u0000${row.kind}`);
    counts.set(row.id, ceiling === undefined ? null : countUngranted(row, ceiling));
  }
  return counts;
}
