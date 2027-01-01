export type MappingEntityType = "org" | "catalog_item";
export type MappingConfidence =
  | "existing_link"
  | "exact_email"
  | "exact_sku"
  | "exact_name"
  | "none"
  | "ambiguous";
export type MappingLinkStatus = "suggested" | "confirmed" | "create_new" | "unlinked";
/**
 * Mirrors `MappingSyncStatus` in
 * apps/api/src/services/accounting/accountingMappingService.ts.
 * `synced_with_tax_variance` is a Phase C invoice-push outcome that org/item
 * rows never produce themselves — but the API's union is one union, so a
 * missing arm here would have fallen through to the `pending` default and told
 * the operator a synced row was still waiting.
 */
export type MappingSyncStatus =
  | "pending"
  | "synced"
  | "error"
  | "synced_with_tax_variance";

export interface MappingProposal {
  breezeEntityType: MappingEntityType;
  breezeEntityId: string;
  breezeDisplayName: string;
  remoteEntityType: "Customer" | "Item";
  proposedRemoteId: string | null;
  proposedRemoteName: string | null;
  confidence: MappingConfidence;
  linkStatus: MappingLinkStatus;
  syncStatus: MappingSyncStatus;
  lastError: string | null;
}

/** A provider record returned by GET /accounting/:provider/remote-candidates. */
export interface RemoteCandidate {
  id: string;
  displayName: string;
  email?: string | null;
  sku?: string | null;
  currencyCode?: string | null;
  archived?: boolean;
}
