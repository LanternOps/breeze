import { useEffect, useMemo } from "react";
import { Loader2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { useFeatureDirty } from "./featureEditing";
import MspTradeNote from "./MspTradeNote";
import { usePickerRows, withParams } from "./usePickerRows";
import { ErrorState, StateRegion } from "../../shared/states";
type PolicyOption = {
  id: string;
  name: string;
  /** Present on `/configuration-policies/eligible-parents` rows (#5080). */
  ownerScope?: "organization" | "partner";
  orgId?: string | null;
};
type PolicyLinkSelectorProps = {
  fetchUrl: string;
  selectedId: string | null;
  /** The name of the selected policy, when the page knows it and the list may not hold it. */
  selectedName?: string;
  /** The organization that owns it, when the page knows it. */
  selectedOrgId?: string | null;
  /** The words beside a policy's name for the organization that owns it; null for none. */
  ownerLabel?: (orgId: string) => string | null;
  onSelect: (id: string | null) => void;
  onPolicyNameResolved?: (name: string) => void;
  /** Filter out this ID from the options (e.g. to exclude the current policy) */
  excludeId?: string;
  /**
   * The organization of the policy that links the choice, null for one for all
   * organizations. The server refuses a link to another organization's item, so
   * none is offered. Absent: the list is offered as it was read.
   */
  policyOrgId?: string | null;
};
export default function PolicyLinkSelector({
  fetchUrl,
  selectedId,
  selectedName,
  selectedOrgId,
  ownerLabel,
  onSelect,
  onPolicyNameResolved,
  excludeId,
  policyOrgId,
}: PolicyLinkSelectorProps) {
  useTranslation("policies");
  const { markDirty } = useFeatureDirty();
  // These routes have no search, so every page is read: each policy can be chosen.
  const { rows, gone, held, total, error, reading, partial, moved, readMore } = usePickerRows(
    // The policy's own organization, which is not always the one in the header.
    policyOrgId ? withParams(fetchUrl, { orgId: policyOrgId }) : fetchUrl,
    {
    all: true,
    pageBy: "offset",
  });
  const linkable = (option: PolicyOption) =>
    policyOrgId === undefined || typeof option.orgId !== "string" || option.orgId === policyOrgId;
  const options = useMemo<PolicyOption[]>(
    () =>
      rows
        .filter((p) => p.id !== excludeId)
        .map((p) => ({
          id: p.id,
          name: p.name,
          ownerScope: p.ownerScope === "partner" || p.ownerScope === "organization" ? p.ownerScope : undefined,
          orgId: p.orgId,
        })),
    [rows, excludeId],
  );
  useEffect(() => {
    if (selectedId && onPolicyNameResolved && options.length > 0) {
      const match = options.find((o) => o.id === selectedId);
      if (match) onPolicyNameResolved(match.name);
    }
  }, [selectedId, options, onPolicyNameResolved]);
  const labelOf = (name: string, orgId: string | null | undefined, ownerScope?: PolicyOption["ownerScope"]) => {
    const owner =
      ownerScope === "partner"
        ? i18n.t("policies:configurationPolicies.featureTabs.policyLinkSelector.allOrgs")
        : orgId && ownerLabel?.(orgId);
    return owner ? `${name} (${owner})` : name;
  };
  const selected = options.find((o) => o.id === selectedId);
  // Its place is the first one from the start, so that no option moves when it is read.
  function selectedLabel(): string {
    if (selected) return labelOf(selected.name, selected.orgId, selected.ownerScope);
    if (selectedName) return labelOf(selectedName, selectedOrgId);
    if (reading) return i18n.t("common:states.loading");
    return error
      ? i18n.t("policies:configurationPolicies.featureTabs.storedChoice.nameNotRead")
      : i18n.t("policies:configurationPolicies.featureTabs.storedChoice.notInList");
  }
  const spinner = (
    <div role="status" data-state-loading="" className="flex items-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" />
      {i18n.t(
        "policies:configurationPolicies.featureTabs.policyLinkSelector.loadingPolicies",
      )}
    </div>
  );
  const offered = options.filter((o) => o.id !== selectedId && linkable(o));
  const none = offered.length === 0 && !selectedId;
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
            aria-label={i18n.t(
              "policies:configurationPolicies.featureTabs.policyLinkSelector.selectAPolicy",
            )}
            value={selectedId ?? ""}
            onChange={(e) => {
              markDirty();
              onSelect(e.target.value || null);
            }}
            className="h-10 min-w-0 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            <option value="">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.policyLinkSelector.selectAPolicy",
              )}
            </option>
            {selectedId && <option value={selectedId}>{selectedLabel()}</option>}
            {offered.map((opt) => (
              <option key={opt.id} value={opt.id} disabled={gone.has(opt.id)}>
                {labelOf(opt.name, opt.orgId, opt.ownerScope)}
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
            {moved
              ? i18n.t(
                  "policies:configurationPolicies.featureTabs.inlineEntityPicker.listMoved",
                )
              : i18n.t(
                  "policies:configurationPolicies.featureTabs.policyLinkSelector.partial",
                  { shown: held, total },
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
