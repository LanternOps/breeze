import { useState, useEffect } from "react";
import { Loader2, X } from "lucide-react";
import { fetchWithAuth } from "../../../stores/auth";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { useFeatureDirty } from "./featureEditing";
import MspTradeNote from "./MspTradeNote";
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
  const [options, setOptions] = useState<PolicyOption[]>([]);
  // Set only when the server has more policies than it sent.
  const [partial, setPartial] = useState<{ shown: number; total: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setFailed(false);
      try {
        const response = await fetchWithAuth(fetchUrl);
        if (!response.ok) throw new Error(`${fetchUrl} answered ${response.status}`);
        const json = await response.json();
        const list = Array.isArray(json.data)
          ? json.data
          : Array.isArray(json)
            ? json
            : [];
        const mapped: PolicyOption[] = list.map((p: any) => ({
          id: p.id,
          name: p.name,
          ownerScope: p.ownerScope === "partner" || p.ownerScope === "organization" ? p.ownerScope : undefined,
        }));
        const total = json.pagination?.total;
        if (!cancelled) {
          setOptions(
            excludeId ? mapped.filter((o) => o.id !== excludeId) : mapped,
          );
          setPartial(
            typeof total === "number" && total > mapped.length
              ? { shown: mapped.length, total }
              : null,
          );
        }
      } catch (err) {
        console.error("[PolicyLinkSelector] policies could not be read:", err);
        if (!cancelled) {
          setOptions([]);
          setFailed(true);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [fetchUrl, attempt]);
  useEffect(() => {
    if (selectedId && onPolicyNameResolved && options.length > 0) {
      const match = options.find((o) => o.id === selectedId);
      if (match) onPolicyNameResolved(match.name);
    }
  }, [selectedId, options, onPolicyNameResolved]);
  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        {i18n.t(
          "policies:configurationPolicies.featureTabs.policyLinkSelector.loadingPolicies",
        )}
      </div>
    );
  }
  if (failed) {
    return (
      <div
        role="alert"
        data-testid="policy-link-selector-error"
        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
      >
        <div>
          <p>
            {i18n.t(
              "policies:configurationPolicies.featureTabs.policyLinkSelector.failedToFetchPolicies",
            )}
          </p>
          {selectedId && (
            <p>
              {i18n.t(
                "policies:configurationPolicies.featureTabs.policyLinkSelector.currentChoiceKept",
              )}
            </p>
          )}
        </div>
        <button
          type="button"
          data-feature-dirty-ignore
          onClick={() => setAttempt((n) => n + 1)}
          className="rounded-md border border-destructive/40 bg-background px-2 py-1 font-medium"
        >
          {i18n.t("common:actions.retry")}
        </button>
      </div>
    );
  }
  const unlisted = !!selectedId && !options.some((o) => o.id === selectedId);
  if (options.length === 0 && !unlisted) {
    return (
      <p className="text-sm text-muted-foreground">
        {i18n.t(
          "policies:configurationPolicies.featureTabs.policyLinkSelector.noExistingPoliciesFound",
        )}
      </p>
    );
  }
  return (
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
            {selectedName || i18n.t(
                "policies:configurationPolicies.featureTabs.storedChoice.notInList",
              )}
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
    {partial && (
      <p data-testid="policy-link-selector-partial" className="mt-1 text-xs text-muted-foreground">
        {i18n.t(
          "policies:configurationPolicies.featureTabs.policyLinkSelector.partial",
          partial,
        )}
      </p>
    )}
    <MspTradeNote />
    </>
  );
}
