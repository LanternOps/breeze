import { useCallback, useContext, useRef, useState, useEffect } from "react";
import { Package } from "lucide-react";
import type { FeatureTabProps } from "./types";
import { FEATURE_META } from "./types";
import { useFeatureLink } from "./useFeatureLink";
import FeatureTabShell from "./FeatureTabShell";
import { useChangeForPolicy } from "./useChangeForPolicy";
import { FeatureDirtyReporterContext, useFeatureReadOnly } from "./featureEditing";
import { featureEditProps } from "./featureEditAction";
import PolicyLinkSelector from "./PolicyLinkSelector";
import SoftwarePolicyCoverageBadge from "../../software/SoftwarePolicyCoverageBadge";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { fetchWithAuth } from "../../../stores/auth";
type PolicySummary = {
  name: string;
  mode: string;
  rules?: {
    software?: Array<{
      name: string;
      vendor?: string;
    }>;
  };
};
function SoftwarePolicyLinkEditor({
  policyId,
  existingLink,
  onLinkChanged,
  parentLink,
  additiveSoftwarePoliciesEnabled,
}: FeatureTabProps) {
  useTranslation("policies");
  const { save, remove, saving, error, clearError } = useFeatureLink(policyId);
  const isInherited = !!parentLink && !existingLink;
  const change = useChangeForPolicy(isInherited);
  const effectiveLink = existingLink ?? parentLink;
  const [selectedPolicyId, setSelectedPolicyId] = useState<string | null>(
    effectiveLink?.featurePolicyId ?? null,
  );
  const [linkedPolicySummary, setLinkedPolicySummary] =
    useState<PolicySummary | null>(null);
  // #5080: the initializer above only runs once, at mount — if `parentLink`
  // arrives afterward (or `existingLink` is cleared, e.g. by handleLinkChanged
  // after a revert on this or another tab causing a re-render), the selection
  // must re-sync rather than freeze the stale answer. Own link always wins.
  useEffect(() => {
    if (!existingLink) setSelectedPolicyId(parentLink?.featurePolicyId ?? null);
  }, [existingLink, parentLink]);
  const meta = FEATURE_META.software_policy;
  // Fetch linked policy summary for read-only display
  useEffect(() => {
    setLinkedPolicySummary(null);
    if (!selectedPolicyId || !meta.fetchUrl) {
      return;
    }
    let cancelled = false;
    fetchWithAuth(`${meta.fetchUrl}/${selectedPolicyId}`)
      .then(async (res) => {
        if (!res.ok || cancelled) return;
        const json = await res.json();
        const data = json.data ?? json;
        if (!cancelled) {
          setLinkedPolicySummary({
            name: data.name,
            mode: data.mode,
            rules: data.rules,
          });
        }
      })
      .catch((err) => {
        console.warn(
          `[SoftwarePolicyTab] Failed to load linked policy ${selectedPolicyId}:`,
          err,
        );
      });
    return () => {
      cancelled = true;
    };
  }, [selectedPolicyId, meta.fetchUrl]);
  const handleSave = async () => {
    if (!selectedPolicyId) return;
    clearError();
    const result = await save(existingLink?.id ?? null, {
      featureType: "software_policy",
      featurePolicyId: selectedPolicyId,
    });
    if (result) onLinkChanged(result, "software_policy");
  };
  const handleRemove = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id);
    if (ok) {
      onLinkChanged(null, "software_policy", existingLink.id);
      setSelectedPolicyId(null);
      setLinkedPolicySummary(null);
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
      saveDisabled={!selectedPolicyId}
      {...(!additiveSoftwarePoliciesEnabled && change.shellProps)}
      {...featureEditProps(existingLink, parentLink, { remove: handleRemove })}
      isInherited={isInherited}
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
              onSelect={setSelectedPolicyId}
            />
          )}
        </div>

        {/* Read-only summary of linked policy */}
        {linkedPolicySummary && (
          <div className="rounded-md border bg-muted/20 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-sm font-medium">{linkedPolicySummary.name}</h4>
              {selectedPolicyId && (
                <SoftwarePolicyCoverageBadge policyId={selectedPolicyId} />
              )}
            </div>
            <p className="mt-1 text-xs text-muted-foreground capitalize">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.softwarePolicyTab.mode",
              )}
              {linkedPolicySummary.mode}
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
          </div>
        )}
      </div>
    </FeatureTabShell>
  );
}

function LinkEditor({
  reportEdit,
  ...props
}: FeatureTabProps & { reportEdit: (id: string, dirty: boolean) => void }) {
  const id = props.existingLink?.id ?? props.parentLink?.id ?? "new";
  const reportDirty = useCallback((dirty: boolean) => reportEdit(id, dirty), [id, reportEdit]);
  return (
    <FeatureDirtyReporterContext.Provider value={reportDirty}>
      <SoftwarePolicyLinkEditor {...props} />
    </FeatureDirtyReporterContext.Provider>
  );
}

export default function SoftwarePolicyTab(props: FeatureTabProps) {
  const { t } = useTranslation("policies");
  const [adding, setAdding] = useState(false);
  const readOnly = useFeatureReadOnly();
  // Each shell reports independently. Saving or mounting a sibling must not
  // clear the page's unsaved-changes warning for another editor.
  const reportDirty = useContext(FeatureDirtyReporterContext);
  const dirtyEditors = useRef(new Set<string>());
  const reportEdit = useCallback((id: string, dirty: boolean) => {
    if (dirty) dirtyEditors.current.add(id);
    else dirtyEditors.current.delete(id);
    reportDirty(dirtyEditors.current.size > 0);
  }, [reportDirty]);

  const ownLinks = props.siblingLinks?.filter((link) => link.featureType === "software_policy")
    ?? (props.existingLink ? [props.existingLink] : []);
  const additive = props.additiveSoftwarePoliciesEnabled === true;
  // An MSP policy may serve both modes. Keep the legacy controls for
  // its first link and allow additional links for opted-in organizations.
  const allowMultiple = additive || props.orgId === null;
  if (!allowMultiple && ownLinks.length <= 1) {
    // The default is still closest-wins. Keep the inherited editor locked
    // until Change for this policy, and Reset when an override exists.
    return <SoftwarePolicyLinkEditor {...props} existingLink={ownLinks[0]} />;
  }

  const ownIds = new Set(ownLinks.map((link) => link.id));
  const inheritedLinks = props.allLinks?.filter((link) => link.featureType === "software_policy" && !ownIds.has(link.id))
    ?? (props.parentLink ? [props.parentLink] : []);
  const hasLinks = ownLinks.length + inheritedLinks.length > 0;
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t("configurationPolicies.featureTabs.softwarePolicyTab.policiesApplyTogether")}
      </p>
      {ownLinks.map((link) => (
        <LinkEditor
          key={link.id}
          {...props}
          reportEdit={reportEdit}
          existingLink={link}
          parentLink={!additive && ownLinks.length === 1 ? props.parentLink : undefined}
        />
      ))}
      {(additive || !ownLinks.length) && inheritedLinks.map((link) => (
        <LinkEditor
          key={link.id}
          {...props}
          reportEdit={reportEdit}
          existingLink={undefined}
          parentLink={link}
        />
      ))}
      {(adding || !hasLinks) && (
        <LinkEditor
          key="new-software-policy"
          {...props}
          reportEdit={reportEdit}
          existingLink={undefined}
          parentLink={undefined}
          onLinkChanged={(link, type, removedId) => {
            props.onLinkChanged(link, type, removedId);
            if (link) setAdding(false);
          }}
        />
      )}
      {allowMultiple && !readOnly && !adding && hasLinks && (
        <button
          type="button"
          className="rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted"
          onClick={() => setAdding(true)}
        >
          {t("configurationPolicies.featureTabs.softwarePolicyTab.addSoftwarePolicy")}
        </button>
      )}
    </div>
  );
}
