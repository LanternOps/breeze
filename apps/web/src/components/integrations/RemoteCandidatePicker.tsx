import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { ACCOUNTING_PROVIDER_NAMES, type AccountingProviderId } from "../../lib/accountingProviders";
import type { RemoteCandidate } from "./accountingMappingTypes";
import type { CandidateSearch } from "./useRemoteCandidates";

interface PickerProps {
  provider: AccountingProviderId;
  rowId: string;
  /** The Breeze record of the row, for the names of the two fields. */
  rowName: string;
  disabled: boolean;
  /** The remote id currently chosen for this row (may be the API's suggestion). */
  value: string;
  /** The API's own suggested match, kept selectable even before any search. */
  proposed: { id: string; displayName: string } | null;
  search: CandidateSearch;
  onSearch(term: string): void;
  onSelect(remoteId: string): void;
}

/**
 * Live provider lookup for one mapping row. It holds nothing itself: the list
 * draws each row twice (table and phone card), and unmounts it with its page.
 */
export function RemoteCandidatePicker({ provider, rowId, rowName, disabled, value, proposed, search, onSearch, onSelect }: PickerProps) {
  const { t } = useTranslation("integrations");
  const providerName = ACCOUNTING_PROVIDER_NAMES[provider];
  const { term, candidates, searching, names } = search;

  const labelOf = (candidate: RemoteCandidate) => {
    const suffix = candidate.sku ? ` (${candidate.sku})` : candidate.email ? ` (${candidate.email})` : "";
    return `${candidate.displayName}${suffix}${candidate.archived ? ` · ${t("accountingMapping.archived")}` : ""}`;
  };
  // Suggested match first, then search hits, de-duplicated by remote id. The
  // currently selected id is always present as an option even when it is in
  // neither list (a stale suggestion, or a search that has since been cleared),
  // so the controlled <select> never points at an option that doesn't exist.
  const options: { id: string; label: string; archived: boolean }[] = [];
  const seen = new Set<string>();
  // Live candidates before archived ones (Xero W03: archived remote records
  // are still valid link targets, but shouldn't crowd out active matches).
  const ordered = [...(candidates ?? [])].sort((a, b) => Number(!!a.archived) - Number(!!b.archived));
  for (const candidate of [...(proposed ? [proposed as RemoteCandidate] : []), ...ordered]) {
    if (seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    options.push({ id: candidate.id, label: labelOf(candidate), archived: !!candidate.archived });
  }
  if (value && !seen.has(value)) {
    const known = names[value];
    options.unshift({ id: value, label: known ? labelOf(known) : value, archived: !!known?.archived });
  }

  return (
    <div className="space-y-1">
      <input
        type="search"
        data-testid={`${provider}-mapping-search-${rowId}`}
        value={term}
        disabled={disabled}
        onChange={(e) => onSearch(e.target.value)}
        placeholder={t("accountingMapping.searchPlaceholder", { provider: providerName })}
        aria-label={`${t("accountingMapping.searchPlaceholder", { provider: providerName })}: ${rowName}`}
        className="w-48 max-w-full rounded-md border bg-background px-2 py-1"
      />
      <select
        data-testid={`${provider}-mapping-remote-${rowId}`}
        aria-label={`${t("accountingMapping.remoteRecord", { provider: providerName })}: ${rowName}`}
        value={value}
        disabled={disabled}
        onChange={(e) => onSelect(e.target.value)}
        className="block w-48 max-w-full rounded-md border bg-background px-2 py-1"
      >
        <option value="">—</option>
        {options.map((option) => (
          <option
            key={option.id}
            value={option.id}
            data-testid={option.archived ? `${provider}-candidate-archived-${option.id}` : undefined}
          >
            {option.label}
          </option>
        ))}
      </select>
      {searching && (
        <p data-testid={`${provider}-mapping-searching-${rowId}`} className="text-xs text-muted-foreground">
          {t("accountingMapping.searching", { provider: providerName })}
        </p>
      )}
      {!searching && candidates?.length === 0 && (
        <p data-testid={`${provider}-mapping-no-candidates-${rowId}`} className="text-xs text-muted-foreground">
          {t("accountingMapping.noCandidates", { provider: providerName })}
        </p>
      )}
    </div>
  );
}
