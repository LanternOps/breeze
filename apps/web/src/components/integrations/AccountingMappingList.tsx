import { useCallback, useMemo } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import type { FilterFieldDefinition } from "@breeze/shared";
import { useOpensRecords } from "@/hooks/useOpensRecords";
import { ACCOUNTING_PROVIDER_NAMES, type AccountingProviderId } from "../../lib/accountingProviders";
import { oneValuePerField, valueOfField } from "../patches/oneValueFilter";
import { EntityLink } from "../shared/EntityLink";
import { FilterBar, type QuickFilter } from "../shared/filter";
import { ObjectList, type ListColumn, type ListQueryState, type ListSource, type ObjectAction } from "../shared/list";
import { MissingValue, type LoadError } from "../shared/states";
import type { MappingConfidence, MappingEntityType, MappingLinkStatus, MappingProposal, MappingSyncStatus } from "./accountingMappingTypes";
import { RemoteCandidatePicker } from "./RemoteCandidatePicker";
import { useKeptRows } from "./useKeptRows";
import type { CandidateSearch } from "./useRemoteCandidates";

type Match = "linked" | "suggested" | "ambiguous" | "none";

// `existing_link` is a recorded link, not a guess — labelling it "Suggested
// match" told the operator Breeze had proposed the mapping they themselves
// confirmed. The API only reports it for a persisted row that actually carries
// a remote id (confidenceForMapping, accountingMappingService.ts).
const MATCH_OF: Record<MappingConfidence, Match> = {
  existing_link: "linked", exact_email: "suggested", exact_sku: "suggested", exact_name: "suggested", ambiguous: "ambiguous", none: "none",
};
const matchOf = (proposal: MappingProposal): Match => MATCH_OF[proposal.confidence] ?? "suggested";

const FILTER_VALUES = {
  decision: ["suggested", "confirmed", "create_new", "unlinked"] satisfies MappingLinkStatus[],
  sync: ["pending", "synced", "synced_with_tax_variance", "error"] satisfies MappingSyncStatus[],
  match: ["linked", "suggested", "ambiguous", "none"] satisfies Match[],
};
const DEFAULT_COLUMNS = ["name", "match", "remote"];

const matchLabels = (t: TFunction): Record<Match, string> => ({
  linked: t("accountingMapping.linkedMatch"),
  suggested: t("accountingMapping.suggestedMatch"),
  ambiguous: t("accountingMapping.ambiguousMatch"),
  none: t("accountingMapping.noMatch"),
});
// "Pending" read as "Breeze is working on it"; it actually means the decision
// never left Breeze. Name the states after where the record IS.
const syncLabels = (t: TFunction, provider: string): Record<MappingSyncStatus, string> => ({
  pending: t("accountingMapping.notSynced"),
  synced: t("accountingMapping.inProvider", { provider }),
  synced_with_tax_variance: t("accountingMapping.syncedWithTaxVariance"),
  error: t("accountingMapping.syncFailed"),
});
const decisionLabels = (t: TFunction): Record<MappingLinkStatus, string> => ({
  suggested: t("accountingMapping.needsDecision"),
  confirmed: t("accountingMapping.confirmed"),
  create_new: t("accountingMapping.createNew"),
  unlinked: t("accountingMapping.notLinked"),
});

export function accountingMappingFilterFields(t: TFunction, provider: string): FilterFieldDefinition[] {
  const field = (key: keyof typeof FILTER_VALUES, label: string, enumLabels: Record<string, string>): FilterFieldDefinition => ({
    key, label, category: "accountingMapping", categoryLabel: t("accountingMapping.mappingTitle"),
    type: "enum", operators: ["equals"], enumValues: [...FILTER_VALUES[key]], enumLabels,
  });
  return [
    field("decision", t("accountingMapping.decision"), decisionLabels(t)),
    field("sync", t("common:labels.status"), syncLabels(t, provider)),
    field("match", t("accountingMapping.suggestedMatch"), matchLabels(t)),
  ];
}

export interface AccountingMappingListProps {
  provider: AccountingProviderId;
  entityType: MappingEntityType;
  proposals: MappingProposal[];
  loading: boolean;
  error: LoadError | null;
  onRetry(): void;
  /** Whether this person may decide on and send these records. */
  canWrite: boolean;
  /** The record chosen for a row and not saved yet, or the one the server proposes. */
  remoteIdFor(proposal: MappingProposal): string;
  onSelectRemote(rowId: string, remoteId: string): void;
  searchOf(rowId: string): CandidateSearch;
  onSearchRemote(rowId: string, term: string): void;
  busy: Readonly<Record<string, boolean>>;
  errors: Readonly<Record<string, string | null>>;
  /** Rows whose name exists in the provider already. */
  duplicates: Readonly<Record<string, string>>;
  /** Why nothing can be created in the provider yet, or null. */
  createBlocked: string | null;
  onConfirm(proposal: MappingProposal, remoteId: string): Promise<void>;
  onCreate(proposal: MappingProposal): Promise<void>;
  onUnlink(proposal: MappingProposal): Promise<void>;
  onSync(proposal: MappingProposal): Promise<void>;
}

/**
 * The customers or the items to map. The server sends all of them, so search,
 * filter, order and pages are made here, and none of them sends anything.
 */
export function AccountingMappingList({
  provider, entityType, proposals, loading, error, onRetry, canWrite, remoteIdFor, onSelectRemote, searchOf, onSearchRemote,
  busy, errors, duplicates, createBlocked, onConfirm, onCreate, onUnlink, onSync,
}: AccountingMappingListProps) {
  const { t } = useTranslation("integrations");
  const providerName = ACCOUNTING_PROVIDER_NAMES[provider];
  const opens = useOpensRecords();
  const { keep, keeps } = useKeptRows();
  const label = entityType === "org" ? t("accountingMapping.customers") : t("accountingMapping.items");

  // Not memoised: the cells show what was chosen, typed and answered for each row.
  const columns: ListColumn<MappingProposal>[] = [
    {
      id: "name",
      label: t("common:labels.name"),
      locked: true,
      card: "title",
      sortKey: "name",
      exportValue: (p) => p.breezeDisplayName,
      cell: (p) => {
        const id = p.breezeEntityId;
        // The hint explains a decision the operator made; a row they never
        // touched is unsynced simply because nothing was decided.
        const hint = p.syncStatus === "pending" && (p.linkStatus === "confirmed" || p.linkStatus === "create_new")
          ? t("accountingMapping.notSyncedHint", { provider: providerName })
          : undefined;
        const tone = p.syncStatus === "error" ? "text-destructive-ink" : p.syncStatus === "pending" ? "text-warning-ink" : "text-muted-foreground";
        return (
          <div className="min-w-0 sm:max-w-32 2xl:max-w-64">
            <div className="break-words font-medium">
              {p.breezeEntityType === "org"
                ? // Wraps: a long name on one line would push the record, which is what is decided here, out of view.
                  <EntityLink kind="org" id={opens.org ? id : ""} name={p.breezeDisplayName} className="[&>span]:whitespace-normal [&>span]:break-words" />
                : p.breezeDisplayName}
            </div>
            <div data-testid={`${provider}-mapping-status-${id}`} title={hint} className={`text-xs font-normal ${tone}`}>
              {syncLabels(t, providerName)[p.syncStatus] ?? t("accountingMapping.notSynced")}
            </div>
            <div data-testid={`${provider}-mapping-linkstatus-${id}`} className="text-xs font-normal text-muted-foreground">
              {p.linkStatus === "suggested" ? null : decisionLabels(t)[p.linkStatus]}
            </div>
          </div>
        );
      },
    },
    {
      id: "match",
      label: t("accountingMapping.suggestedMatch"),
      sortKey: "match",
      exportValue: (p) => matchLabels(t)[matchOf(p)],
      cell: (p) => <span data-testid={`${provider}-mapping-confidence-${p.breezeEntityId}`}>{matchLabels(t)[matchOf(p)]}</span>,
    },
    {
      id: "remote",
      label: t("accountingMapping.remoteRecord", { provider: providerName }),
      locked: true,
      sortKey: "remote",
      exportValue: (p) => p.proposedRemoteName ?? p.proposedRemoteId,
      cell: (p) => {
        const id = p.breezeEntityId;
        const proposed = p.proposedRemoteId ? { id: p.proposedRemoteId, displayName: p.proposedRemoteName ?? p.proposedRemoteId } : null;
        return (
          <div className="space-y-1">
            {canWrite ? (
              <RemoteCandidatePicker
                provider={provider}
                rowId={id}
                rowName={p.breezeDisplayName}
                disabled={!!busy[id]}
                value={remoteIdFor(p)}
                proposed={proposed}
                search={searchOf(id)}
                onSearch={(term) => onSearchRemote(id, term)}
                onSelect={(remoteId) => onSelectRemote(id, remoteId)}
              />
            ) : proposed ? <span className="break-words">{proposed.displayName}</span> : <MissingValue reason="none" />}
            {errors[id] && (
              <p data-testid={`${provider}-mapping-error-${id}`} className="max-w-xs break-words text-xs text-destructive-ink">
                {errors[id]}
              </p>
            )}
            {duplicates[id] && (
              <p data-testid={`${provider}-mapping-duplicate-hint-${id}`} className="max-w-xs text-xs text-muted-foreground">
                {t("accountingMapping.duplicateNameHint", { provider: providerName })}
              </p>
            )}
          </div>
        );
      },
    },
  ];

  const action = (
    offer: Pick<ObjectAction<MappingProposal, never>, "id" | "label" | "primary">,
    act: (proposal: MappingProposal) => Promise<void>,
    blocked: (proposal: MappingProposal) => string | null,
  ): ObjectAction<MappingProposal, never> => ({
    ...offer,
    surfaces: ["row"],
    appliesTo: (p) => {
      const reason = busy[p.breezeEntityId] ? t("common:states.saving") : blocked(p);
      return reason === null ? true : { reason };
    },
    run: async (targets) => {
      const proposal = targets.mode === "ids" ? proposals.find((p) => p.breezeEntityId === targets.ids[0]) : undefined;
      if (!proposal) return;
      // Decided under "still needs a decision": the row stays, with its result.
      keep(proposal.breezeEntityId);
      await act(proposal);
    },
  });
  const actions = canWrite ? [
    action(
      { id: "confirm", label: t("accountingMapping.confirmMatch"), primary: true },
      (p) => onConfirm(p, remoteIdFor(p)),
      (p) => (remoteIdFor(p) ? null : t("accountingMapping.chooseRecordFirst", { provider: providerName })),
    ),
    action({ id: "create", label: t("accountingMapping.createNew") }, onCreate, () => createBlocked),
    action({ id: "unlink", label: t("accountingMapping.unlink") }, onUnlink, (p) => (p.linkStatus === "unlinked" ? t("accountingMapping.notLinked") : null)),
    // Only a create needs the income account: a row that is linked sends an update.
    action({ id: "sync", label: t("accountingMapping.syncNow") }, onSync, (p) => {
      // The server sends only what was decided.
      if (p.linkStatus !== "confirmed" && p.linkStatus !== "create_new") return t("accountingMapping.decideFirst");
      return p.linkStatus === "create_new" ? createBlocked : null;
    }),
  ] : [];

  const supports = useMemo(() => oneValuePerField(FILTER_VALUES, t("accountingMapping.filterNotHere")), [t]);
  const fields = useMemo(() => accountingMappingFilterFields(t, providerName), [t, providerName]);
  const quickFilters = useMemo<QuickFilter[]>(() => [{
    id: "needs-decision",
    label: t("accountingMapping.needsDecision"),
    condition: { field: "decision", operator: "equals", value: "suggested" },
  }], [t]);

  const matches = useCallback((p: MappingProposal, state: ListQueryState) => {
    // Asked first: it notes what the list shows now.
    if (keeps(p.breezeEntityId, state)) return true;
    const asked = { decision: p.linkStatus, sync: p.syncStatus, match: matchOf(p) };
    for (const key of ["decision", "sync", "match"] as const) {
      const value = valueOfField(state.filter, key);
      if (value !== null && asked[key] !== value) return false;
    }
    const needle = state.search.trim().toLowerCase();
    return needle === "" || p.breezeDisplayName.toLowerCase().includes(needle) || (p.proposedRemoteName?.toLowerCase().includes(needle) ?? false);
  }, [keeps]);
  const source: ListSource<MappingProposal, never> = { kind: "static", whole: true, rows: proposals, supports, matches, loading, error, onRetry };
  const testId = `${provider}-mapping`;

  return (
    <ObjectList<MappingProposal, never>
      listId="accounting-mappings"
      hashPrefix={entityType === "org" ? "customers" : "items"}
      label={`${t("accountingMapping.mappingTitle")}: ${label}`}
      object={entityType === "org" ? t("accountingMapping.customersObject") : t("accountingMapping.itemsObject")}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      source={source}
      getRowId={(p) => p.breezeEntityId}
      getRowLabel={(p) => p.breezeDisplayName}
      rowSelection={false}
      actions={actions}
      toolbar={(list) => (
        <FilterBar
          state={list}
          fields={fields}
          supports={supports}
          advanced={false}
          quickFilters={quickFilters}
          search={{ scope: t("accountingMapping.listSearch", { provider: providerName }), wait: false }}
          testId={`${testId}-filter`}
        />
      )}
      states={{
        empty: (
          <p data-testid={`${testId}-empty`} className="text-sm text-muted-foreground">
            {t("accountingMapping.noProposals", { provider: providerName })}
          </p>
        ),
      }}
      testId={testId}
    />
  );
}
