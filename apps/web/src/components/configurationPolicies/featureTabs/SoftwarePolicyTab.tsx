import { useState, useEffect } from "react";
import { Package } from "lucide-react";
import type { FeatureTabProps } from "./types";
import { FEATURE_META } from "./types";
import { useFeatureLink } from "./useFeatureLink";
import FeatureTabShell from "./FeatureTabShell";
import { useChangeForPolicy } from "./useChangeForPolicy";
import { featureEditProps } from "./featureEditAction";
import PolicyLinkSelector from "./PolicyLinkSelector";
import { LinkedPolicyReadFailed, useLinkedPolicySummary } from "./useLinkedPolicySummary";
import SoftwarePolicyCoverageBadge from "../../software/SoftwarePolicyCoverageBadge";
import { useOrgStore } from "../../../stores/orgStore";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";
type PolicySummary = {
  name: string;
  orgId?: string | null;
  mode: string;
  rules?: {
    software?: Array<{
      name: string;
      vendor?: string;
    }>;
    approved?: LinkedTitle[];
    denied?: LinkedTitle[];
  };
};
type LinkedTitle = { name: string; vendor?: string };
const SHOWN_TITLES = 5;
const MODE_LABELS: Record<string, string> = {
  allowlist: "policies:software.policyForm.allowlist",
  blocklist: "policies:software.policyForm.blocklist",
  audit: "policies:software.policyForm.auditOnly",
};
/** The approved or the denied titles of the linked policy, the first few by name. */
function LinkedTitles({ list, titles }: { list: "approved" | "denied"; titles: LinkedTitle[] | undefined }) {
  if (!titles?.length) return null;
  const more = titles.length - SHOWN_TITLES;
  return (
    <div className="mt-2" data-testid={`linked-policy-${list}`}>
      <p className="text-xs font-medium text-muted-foreground">
        {i18n.t(
          /* i18n-dynamic */ list === "approved" ? "policies:software.oppositeRules.approvedCount" : "policies:software.oppositeRules.deniedCount",
          { formatted: formatNumber(titles.length) },
        )}
      </p>
      <ul className="mt-1 space-y-1">
        {titles.slice(0, SHOWN_TITLES).map((title, i) => (
          <li key={i} className="break-words text-xs text-muted-foreground">
            {title.name}
            {title.vendor ? ` (${title.vendor})` : ""}
          </li>
        ))}
        {more > 0 && (
          <li className="text-xs text-muted-foreground">
            {i18n.t("policies:software.oppositeRules.andMore", { formatted: formatNumber(more) })}
          </li>
        )}
      </ul>
    </div>
  );
}
export default function SoftwarePolicyTab({
  policyId,
  existingLink,
  onLinkChanged,
  parentLink,
  orgId,
}: FeatureTabProps) {
  useTranslation("policies");
  const organizations = useOrgStore((s) => s.organizations);
  const { save, remove, saving, error, clearError } = useFeatureLink(policyId);
  const isInherited = !!parentLink && !existingLink;
  const change = useChangeForPolicy(isInherited);
  const effectiveLink = existingLink ?? parentLink;
  const [selectedPolicyId, setSelectedPolicyId] = useState<string | null>(
    effectiveLink?.featurePolicyId ?? null,
  );
  // #5080: the initializer above only runs once, at mount — if `parentLink`
  // arrives afterward (or `existingLink` is cleared, e.g. by handleLinkChanged
  // after a revert on this or another tab causing a re-render), the selection
  // must re-sync rather than freeze the stale answer. Own link always wins.
  useEffect(() => {
    if (!existingLink) setSelectedPolicyId(parentLink?.featurePolicyId ?? null);
  }, [existingLink, parentLink]);
  const meta = FEATURE_META.software_policy;
  const linkedPolicy = useLinkedPolicySummary<PolicySummary>(meta.fetchUrl, selectedPolicyId);
  const linkedPolicySummary = linkedPolicy.data;
  // Save was clicked with no policy chosen.
  const [choiceMissing, setChoiceMissing] = useState(false);
  const handleSave = async () => {
    if (!selectedPolicyId) {
      setChoiceMissing(true);
      return;
    }
    clearError();
    const result = await save(existingLink?.id ?? null, {
      featureType: "software_policy",
      featurePolicyId: selectedPolicyId,
    });
    if (result) onLinkChanged(result, "software_policy");
  };
  const handleRemove = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
    if (ok) {
      onLinkChanged(null, "software_policy");
      setSelectedPolicyId(null);
    }
  };
  const handleRevert = async () => {
    if (!existingLink || !parentLink) return;
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
    if (ok) {
      onLinkChanged(null, "software_policy");
      setSelectedPolicyId(parentLink.featurePolicyId ?? null);
    }
  };
  return (
    <FeatureTabShell
      title={meta.label}
      description={meta.description}
      icon={<Package className="h-5 w-5" />}
      isConfigured={!!effectiveLink}
      saving={saving}
      error={error}
      onSave={handleSave}
      {...featureEditProps(existingLink, parentLink, { remove: handleRemove, reset: handleRevert })}
      isInherited={isInherited}
      {...change.shellProps}
    >
      <div className="space-y-4">
        <div>
          <label className="text-sm font-medium">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.softwarePolicyTab.linkSoftwarePolicy",
            )}
          </label>
          <p className="mb-2 text-xs text-muted-foreground">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.softwarePolicyTab.selectAnExistingSoftwarePolicyAllowlistBlocklist",
            )}
          </p>
          {meta.fetchUrl && (
            <PolicyLinkSelector
              fetchUrl={meta.fetchUrl}
              selectedId={selectedPolicyId}
              selectedName={linkedPolicySummary?.name}
              selectedOrgId={linkedPolicySummary?.orgId}
              ownerLabel={(owner) =>
                owner === orgId
                  ? null
                  : (organizations.find((o) => o.id === owner)?.name ??
                    i18n.t(
                      "policies:configurationPolicies.featureTabs.policyLinkSelector.otherOrg",
                    ))
              }
              onSelect={setSelectedPolicyId}
              policyOrgId={orgId}
            />
          )}
          {choiceMissing && !selectedPolicyId && (
            <p data-field-error className="mt-2 text-sm text-destructive-ink">
              {i18n.t("policies:configurationPolicies.featureTabs.policyLinkSelector.chooseFirst")}
            </p>
          )}
        </div>

        {/* Read-only summary of linked policy */}
        <LinkedPolicyReadFailed read={linkedPolicy} />
        {linkedPolicySummary && (
          <div className="rounded-md border bg-muted/20 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-sm font-medium">{linkedPolicySummary.name}</h4>
              {selectedPolicyId && (
                <SoftwarePolicyCoverageBadge policyId={selectedPolicyId} />
              )}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.softwarePolicyTab.mode",
              )}{" "}
              {MODE_LABELS[linkedPolicySummary.mode] ? i18n.t(/* i18n-dynamic */ MODE_LABELS[linkedPolicySummary.mode]!) : linkedPolicySummary.mode}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.softwarePolicyTab.executableRulesInThisPolicyAlsoGate",
              )}
            </p>
            {linkedPolicySummary.rules?.software &&
              linkedPolicySummary.rules.software.length > 0 && (
                <div className="mt-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    {i18n.t(
                      "policies:configurationPolicies.featureTabs.softwarePolicyTab.rules",
                    )}
                    {linkedPolicySummary.rules.software.length}):
                  </p>
                  <ul className="mt-1 space-y-1">
                    {linkedPolicySummary.rules.software
                      .slice(0, 5)
                      .map((rule, i) => (
                        <li key={i} className="text-xs text-muted-foreground">
                          {rule.name}
                          {rule.vendor ? ` (${rule.vendor})` : ""}
                        </li>
                      ))}
                    {linkedPolicySummary.rules.software.length > 5 && (
                      <li className="text-xs text-muted-foreground">
                        {i18n.t(
                          "policies:configurationPolicies.featureTabs.softwarePolicyTab.and",
                        )}
                        {linkedPolicySummary.rules.software.length - 5}
                        {i18n.t(
                          "policies:configurationPolicies.featureTabs.softwarePolicyTab.more",
                        )}
                      </li>
                    )}
                  </ul>
                </div>
              )}
            <LinkedTitles list="approved" titles={linkedPolicySummary.rules?.approved} />
            <LinkedTitles list="denied" titles={linkedPolicySummary.rules?.denied} />
          </div>
        )}
      </div>
    </FeatureTabShell>
  );
}
