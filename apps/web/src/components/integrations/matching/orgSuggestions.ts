import type { MatchReviewBlockedItem, MatchReviewItem } from "./SuggestedMatchReviewModal";

/**
 * Mirrors OrgSuggestion from apps/api/src/services/externalTenantMapping.ts,
 * shared by every mapping screen that shows name-match suggestions (Pax8
 * companies, backup provider customers). `TPeer` names the other records of a
 * contested match in the integration's own terms.
 */
export type OrgSuggestion<TPeer> =
  | { status: "match"; orgId: string; orgName: string; tier: "exact" | "normalized" | "code"; matchKey: string }
  | {
      status: "ambiguous";
      candidates: Array<{ orgId: string; orgName: string }>;
      tier: "exact" | "normalized" | "code";
      matchKey: string;
    }
  | {
      status: "contested";
      orgId: string;
      orgName: string;
      tier: "exact" | "normalized" | "code";
      matchKey: string;
      contestedWith: TPeer[];
    };

/** Split rows into reviewable `match` rows and rows that need a manual pick. */
export function buildSuggestionReviewLists<TRow>(
  rows: readonly TRow[],
  read: (row: TRow) => { key: string; externalName: string; suggestion: OrgSuggestion<unknown> | null | undefined },
): { items: MatchReviewItem[]; blocked: MatchReviewBlockedItem[] } {
  const items: MatchReviewItem[] = [];
  const blocked: MatchReviewBlockedItem[] = [];
  for (const row of rows) {
    const { key, externalName, suggestion: s } = read(row);
    if (!s) continue;
    if (s.status === "match") {
      items.push({ key, externalName, targetLabel: s.orgName, tier: s.tier, matchKey: s.matchKey });
    } else {
      blocked.push({ key, externalName, reason: s.status });
    }
  }
  return { items, blocked };
}
