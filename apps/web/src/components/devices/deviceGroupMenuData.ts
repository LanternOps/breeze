// What the Devices list Groups menu reads from the API (#13184 W3b), and the
// group-by-reference filter it applies.
//
// The parsers name every field they keep. A field the API adds later is
// dropped here until it is added on purpose (deviceGroupMenuData.test.ts pins
// the fields the menu needs: createdByMe, evaluation with failedAt, description,
// updatedAt).
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import type { GroupEvaluation } from './GroupEvaluationStatus';
import type { GroupOwnerScope } from './partnerGroups';

/** A group as the menu lists it. Mirrors `mapGroupRow` in apps/api/src/routes/groups.ts. */
export interface MenuGroup {
  id: string;
  name: string;
  description: string | null;
  orgId: string | null;
  /** The site an organization group is limited to: it holds only that site's devices. */
  siteId: string | null;
  ownerScope: GroupOwnerScope;
  type: 'static' | 'dynamic';
  filterConditions: FilterConditionGroup | null;
  evaluation: GroupEvaluation | null;
  createdByMe: boolean;
  /** A partner group an organization session sees by name only (no rule, no evaluation). */
  redacted: boolean;
  /** When the group was last saved: the precondition Update group sends (#13450). Null from an API that omits it. */
  updatedAt: string | null;
}

/** A saved filter the conversion to device groups left unconverted. */
export interface LegacySavedFilter {
  id: string;
  name: string;
  conditions: FilterConditionGroup;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFilterGroup(value: unknown): value is FilterConditionGroup {
  return isRecord(value) && (value.operator === 'AND' || value.operator === 'OR') && Array.isArray(value.conditions);
}

function readEvaluation(value: unknown): GroupEvaluation | null {
  if (!isRecord(value)) return null;
  const { state, evaluatedAt, failedOrgs, failedAt } = value;
  if (state !== 'pending' && state !== 'current' && state !== 'partial') return null;
  return {
    state,
    evaluatedAt: typeof evaluatedAt === 'string' ? evaluatedAt : null,
    failedOrgs: typeof failedOrgs === 'number' ? failedOrgs : 0,
    failedAt: typeof failedAt === 'string' ? failedAt : null,
  };
}

function dataRows(body: unknown): unknown[] {
  return isRecord(body) && Array.isArray(body.data) ? body.data : [];
}

export function parseMenuGroup(row: unknown): MenuGroup | null {
  if (!isRecord(row) || typeof row.id !== 'string' || typeof row.name !== 'string') return null;
  const ownerScope: GroupOwnerScope = row.ownerScope === 'partner' ? 'partner' : 'organization';
  const filterConditions = isFilterGroup(row.filterConditions) ? row.filterConditions : null;
  const evaluation = readEvaluation(row.evaluation);
  return {
    id: row.id,
    name: row.name,
    description: typeof row.description === 'string' ? row.description : null,
    orgId: typeof row.orgId === 'string' ? row.orgId : null,
    siteId: typeof row.siteId === 'string' ? row.siteId : null,
    ownerScope,
    type: row.type === 'static' ? 'static' : 'dynamic',
    filterConditions,
    evaluation,
    createdByMe: row.createdByMe === true,
    // Same test as the Device Groups page: the API redacts a partner group for
    // an organization session to its name (rule and evaluation null).
    redacted: ownerScope === 'partner' && filterConditions === null && evaluation === null,
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null,
  };
}

export function parseMenuGroups(body: unknown): MenuGroup[] {
  return dataRows(body).map(parseMenuGroup).filter((group): group is MenuGroup => group !== null);
}

/** `GET /filters` items with `converted: false` (the /filters shim, contract C8). */
export function parseLegacySavedFilters(body: unknown): LegacySavedFilter[] {
  const filters: LegacySavedFilter[] = [];
  for (const row of dataRows(body)) {
    if (!isRecord(row) || row.converted !== false) continue;
    if (typeof row.id !== 'string' || typeof row.name !== 'string' || !isFilterGroup(row.conditions)) continue;
    filters.push({ id: row.id, name: row.name, conditions: row.conditions });
  }
  return filters;
}

/** The list filter that shows a group's stored members: `groupId equals <id>`. */
export function groupReference(id: string): FilterConditionGroup {
  return { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: id }] };
}

/** The group id when the filter is exactly a group reference, else null. */
export function referencedGroupId(value: FilterConditionGroup | null): string | null {
  if (!value || value.conditions.length !== 1) return null;
  const [only] = value.conditions;
  if (!only || 'conditions' in only) return null;
  const condition = only as FilterCondition;
  return condition.field === 'groupId' && condition.operator === 'equals' && typeof condition.value === 'string'
    ? condition.value
    : null;
}

// Canonical JSON with sorted object keys: a rule read back from a `jsonb`
// column does not keep its key order, so a plain JSON.stringify compare of the
// stored rule and the live filter would differ for the same rule.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

export function sameFilter(a: FilterConditionGroup | null, b: FilterConditionGroup | null): boolean {
  return JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));
}
