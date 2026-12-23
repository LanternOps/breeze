import { useEffect, useMemo } from "react";
import { Loader2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { useFeatureDirty } from "./featureEditing";
import MspTradeNote from "./MspTradeNote";
import { usePickerRows } from "./usePickerRows";
import { ErrorState, StateRegion } from "../../shared/states";
type PolicyOption = {
  id: string;
  name: string;
  /** Present on `/configuration-policies/eligible-parents` rows (#5080). */
  ownerScope?: "organization" | "partner";
};
type PolicyLinkSelectorProps = {
  fetchUrl: string;
  selectedId: string | null;
  /** The name of the selected policy, when the page knows it and the list may not hold it. */
  selectedName?: string;
  onSelect: (id: string | null) => void;
  onPolicyNameResolved?: (name: string) => void;
  /** Filter out this ID from the options (e.g. to exclude the current policy) */
  excludeId?: string;
};
export default function PolicyLinkSelector({
  fetchUrl,
  selectedId,
  selectedName,
  onSelect,
  onPolicyNameResolved,
  excludeId,
}: PolicyLinkSelectorProps) {
  useTranslation("policies");
  const { markDirty } = useFeatureDirty();
  // These routes have no search, so every page is read: each policy can be chosen.
  const { rows, total, error, reading, partial, readMore } = usePickerRows(fetchUrl, {
    all: true,
    pageBy: "offset",
  });
  const options = useMemo<PolicyOption[]>(
    () =>
      rows
        .filter((p) => p.id !== excludeId)
        .map((p) => ({
          id: p.id,
          name: p.name,
          ownerScope: p.ownerScope === "partner" || p.ownerScope === "organization" ? p.ownerScope : undefined,
        })),
    [rows, excludeId],
  );
  useEffect(() => {
    if (selectedId && onPolicyNameResolved && options.length > 0) {
      const match = options.find((o) => o.id === selectedId);
      if (match) onPolicyNameResolved(match.name);
    }
  }, [selectedId, options, onPolicyNameResolved]);
  const unlisted = !!selectedId && !options.some((o) => o.id === selectedId);
  const spinner = (
    <div role="status" data-state-loading="" className="flex items-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" />
      {i18n.t(
        "policies:configurationPolicies.featureTabs.policyLinkSelector.loadingPolicies",
      )}
    </div>
  );
  const none = options.length === 0 && !unlisted;
  return (
    <StateRegion
      className="space-y-2"
      label={i18n.t("policies:configurationPolicies.featureTabs.policyLinkSelector.selectAPolicy")}
    >
      {error && (
        <div data-feature-dirty-ignore>
          <ErrorState
            testId="policy-link-selector-error"
            title={i18n.t(
              "policies:configurationPolicies.featureTabs.policyLinkSelector.failedToFetchPolicies",
            )}
            message={
              selectedId
                ? i18n.t(
                    "policies:configurationPolicies.featureTabs.policyLinkSelector.currentChoiceKept",
                  )
                : undefined
            }
            onRetry={readMore}
          />
        </div>
      )}
      {none && !error && !reading && (
        <p className="text-sm text-muted-foreground">
          {i18n.t(
            "policies:configurationPolicies.featureTabs.policyLinkSelector.noExistingPoliciesFound",
          )}
        </p>
      )}
      {!none && (
        <>
        <div className="flex items-center gap-2">
          <select
            data-testid="policy-link-selector"
            value={selectedId ?? ""}
            onChange={(e) => {
              markDirty();
              onSelect(e.target.value || null);
            }}
            className="h-10 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            <option value="">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.policyLinkSelector.selectAPolicy",
              )}
            </option>
            {unlisted && (
              <option value={selectedId}>
                {selectedName ||
                  (reading
                    ? i18n.t("common:states.loading")
                    : error
                      ? i18n.t(
                          "policies:configurationPolicies.featureTabs.storedChoice.nameNotRead",
                        )
                      : i18n.t(
                          "policies:configurationPolicies.featureTabs.storedChoice.notInList",
                        ))}
              </option>
            )}
            {options.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.ownerScope === "partner"
                  ? `${opt.name} (${i18n.t(
                      "policies:configurationPolicies.featureTabs.policyLinkSelector.allOrgs",
                    )})`
                  : opt.name}
              </option>
            ))}
          </select>
          {selectedId && (
            <button
              type="button"
              onClick={() => {
                markDirty();
                onSelect(null);
              }}
              className="inline-flex h-10 w-10 items-center justify-center rounded-md border text-muted-foreground hover:bg-muted"
              title={i18n.t(
                "policies:configurationPolicies.featureTabs.policyLinkSelector.clearSelection",
              )}
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
        {partial && !reading && !error && (
          <p data-testid="policy-link-selector-partial" className="mt-1 text-xs text-muted-foreground">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.policyLinkSelector.partial",
              { shown: rows.length, total },
            )}
          </p>
        )}
        <MspTradeNote />
        </>
      )}
      {reading && spinner}
    </StateRegion>
  );
}
