// What the filter and the search of the software policies mean. The page holds
// every policy, so both are applied here, in the browser.
import type { TFunction } from "i18next";
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition, FilterOperator } from "@breeze/shared";
import { isOrgIdForHash } from "../devices/orgIdShape";
import { yesNoValue } from "../filters/filterValueLabels";
import { completeConditionsOnly } from "../shared/filter/completeConditionsOnly";
import { isGroup } from "../shared/filter/filterGroup";
import type { FilterSupports } from "../shared/filter/types";
import type { ListQueryState } from "../shared/list/types";
import type { SoftwarePolicy } from "./softwarePolicies";

type Entry = FilterConditionGroup["conditions"][number];
type T = TFunction;

export const POLICY_MODES = ["allowlist", "blocklist", "audit"] as const;
/** The owner of a policy that is for every organization; any other owner is an organization's id. */
export const PARTNER_OWNER = "partner";

const CHOICE: readonly FilterOperator[] = ["in", "notIn", "equals", "notEquals"];
const FIELDS = {
  mode: { operators: CHOICE, takes: (v: unknown) => (POLICY_MODES as readonly unknown[]).includes(v) },
  owner: { operators: CHOICE, takes: (v: unknown) => v === PARTNER_OWNER || (typeof v === "string" && isOrgIdForHash(v)) },
  enforce: { operators: ["equals"] as readonly FilterOperator[], takes: (v: unknown) => yesNoValue(v) !== null },
} as const;
type Field = keyof typeof FIELDS;

export function policyModeLabel(t: T, mode: string): string {
  switch (mode) {
    case "allowlist": return t("policies:software.policyForm.allowlist");
    case "blocklist": return t("policies:software.policyForm.blocklist");
    case "audit": return t("policies:software.policyForm.auditOnly");
    default: return mode;
  }
}

/** The fields the filter bar offers; the organizations come from `withOwners`. */
export function policyFilterFields(t: T): FilterFieldDefinition[] {
  const own = (key: Field) => ({
    key,
    category: "policy",
    categoryLabel: t("policies:software.complianceDashboard.policyDefinitions"),
    operators: [...FIELDS[key].operators],
  });
  return [
    {
      ...own("mode"), label: t("policies:software.complianceDashboard.mode"), type: "enum",
      enumValues: [...POLICY_MODES],
      enumLabels: Object.fromEntries(POLICY_MODES.map((mode) => [mode, policyModeLabel(t, mode)])),
    },
    {
      ...own("owner"), label: t("common:labels.organization"), type: "enum",
      enumValues: [PARTNER_OWNER],
      enumLabels: { [PARTNER_OWNER]: t("policies:software.complianceDashboard.allOrgs") },
    },
    { ...own("enforce"), label: t("policies:software.policyForm.enforceAutoRemediate"), type: "boolean" },
  ];
}

/** Adds the organizations that own a listed policy, by id, with their names. */
export const withOwners = (owners: ReadonlyMap<string, string>) => (field: FilterFieldDefinition): FilterFieldDefinition =>
  field.key !== "owner" ? field : {
    ...field,
    enumValues: [...(field.enumValues ?? []), ...owners.keys()],
    enumLabels: { ...field.enumLabels, ...Object.fromEntries(owners) },
  };

function isKnown({ field, operator, value }: FilterCondition): boolean {
  if (!Object.hasOwn(FIELDS, field)) return false;
  const rule = FIELDS[field as Field];
  if (!rule.operators.includes(operator)) return false;
  return operator === "in" || operator === "notIn"
    ? Array.isArray(value) && value.every((v) => rule.takes(v))
    : rule.takes(value);
}

/** Whether the list can apply the whole filter; one rule for the bar and for a link. */
export function policyFilterSupports(t: T): FilterSupports {
  const complete = completeConditionsOnly(t("common:filterBar.noValue"));
  return (filter) => {
    const answer = complete(filter);
    const unsupported = answer.ok ? [] : [...answer.unsupported];
    const blank = new Set(unsupported.map(({ path }) => path.join(".")));
    const walk = (entry: Entry, path: number[]): void => {
      if (isGroup(entry)) entry.conditions.forEach((c, i) => walk(c, [...path, i]));
      else if (!blank.has(path.join(".")) && !isKnown(entry)) {
        unsupported.push({ path, reason: t("policies:software.complianceDashboard.filterNotHere") });
      }
    };
    walk(filter, []);
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

function meets(policy: SoftwarePolicy, entry: Entry): boolean {
  if (isGroup(entry)) {
    return entry.operator === "OR"
      ? entry.conditions.some((c) => meets(policy, c))
      : entry.conditions.every((c) => meets(policy, c));
  }
  if (entry.field === "enforce") return yesNoValue(entry.value) === policy.enforceMode;
  const held = entry.field === "mode" ? policy.mode : policy.orgId?.toLowerCase() ?? PARTNER_OWNER;
  const chosen = [entry.value].flat().some((v) => String(v).toLowerCase() === held);
  return entry.operator === "notEquals" || entry.operator === "notIn" ? !chosen : chosen;
}

/** Whether the list shows the policy. `texts`: what its row reads as; the search looks in each on its own. */
export function matchesPolicy(
  policy: SoftwarePolicy,
  { filter, search }: Pick<ListQueryState, "filter" | "search">,
  texts: readonly string[],
): boolean {
  const needle = search.trim().toLowerCase();
  if (needle !== "" && !texts.some((text) => text.toLowerCase().includes(needle))) return false;
  return filter === null || meets(policy, filter);
}
