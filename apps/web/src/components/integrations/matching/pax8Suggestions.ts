import type { MatchReviewBlockedItem, MatchReviewItem } from "./SuggestedMatchReviewModal";
import { buildSuggestionReviewLists, type OrgSuggestion } from "./orgSuggestions";

// Mirrors Pax8CompanySuggestion from apps/api/src/services/pax8CompanyMapping.ts.
export type Pax8CompanySuggestion = OrgSuggestion<{ pax8CompanyId: string; pax8CompanyName: string | null }>;

export interface Pax8MappingSummary {
  unmapped: number;
  suggested: number;
  newUnmapped: number;
}

interface SuggestibleCompany {
  pax8CompanyId: string;
  pax8CompanyName: string | null;
  suggestion?: Pax8CompanySuggestion | null;
}

/** Split companies into reviewable `match` rows and rows that need a manual pick. */
export function buildReviewLists(companies: SuggestibleCompany[]): {
  items: MatchReviewItem[];
  blocked: MatchReviewBlockedItem[];
} {
  return buildSuggestionReviewLists(companies, (c) => ({
    key: c.pax8CompanyId,
    externalName: c.pax8CompanyName ?? c.pax8CompanyId,
    suggestion: c.suggestion,
  }));
}
