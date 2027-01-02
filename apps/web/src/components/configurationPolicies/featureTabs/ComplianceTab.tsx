import { useState, useEffect, useId, useRef } from "react";
import {
  ClipboardCheck,
  Plus,
  Trash2,
  ChevronDown,
  ChevronRight,
  FileCode,
  Package,
  GripVertical,
} from "lucide-react";
import type { FeatureTabProps } from "./types";
import { FEATURE_META } from "./types";
import { useFeatureLink } from "./useFeatureLink";
import FeatureTabShell from "./FeatureTabShell";
import { NumberInput } from "./DraftInputs";
import { useChangeForPolicy } from "./useChangeForPolicy";
import { featureEditProps } from "./featureEditAction";
import { useFeatureReadOnly } from "./featureEditing";
import {
  complianceRuleProblems,
  evaluatedRuleType,
  isRuleEntry,
  minimumFreeGb,
  shownVersionOperator,
  type RuleProblem,
} from "./complianceRuleProblems";
import { EntityReads } from "./entityReads";
import { useStoredName } from "./useStoredName";
import FeatureDirtyBridge from "./FeatureDirtyBridge";
import { EntityLink } from "../../shared/EntityLink";
import RemediationScriptPicker, {
  type SelectedScript,
} from "./RemediationScriptPicker";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import {
  COMPLIANCE_RULE_SET_NAME_MAX_LENGTH,
  duplicateComplianceItemNames,
} from "@breeze/shared/validators/complianceInlineSettings";
type RuleType =
  | "required_software"
  | "prohibited_software"
  | "disk_space_minimum"
  | "os_version"
  | "registry_check"
  | "config_check";
type EnforcementLevel = "monitor" | "warn" | "enforce";
type RemediationAction =
  | {
      type: "script";
      scriptId: string;
      scriptName?: string;
    }
  | {
      type: "software_deploy";
      catalogId: string;
      versionId?: string;
      catalogName?: string;
    }
  | {
      type: "none";
    };
type ComplianceRule = {
  type: RuleType;
  description?: string;
  remediation?: RemediationAction;
  softwareName?: string;
  softwareVersion?: string;
  versionOperator?: string;
  prohibitedName?: string;
  minGb?: number;
  // Older names of minGb and minOsVersion, which the server still reads.
  diskSpaceGB?: number;
  osMinVersion?: string;
  diskPath?: string;
  osType?: string;
  minOsVersion?: string;
  registryPath?: string;
  registryValueName?: string;
  registryExpectedValue?: string;
  configFilePath?: string;
  configKey?: string;
  configExpectedValue?: string;
};
type ComplianceItem = {
  name: string;
  rules: ComplianceRule[];
  enforcementLevel: EnforcementLevel;
  checkIntervalMinutes: number;
};
const defaultItem: ComplianceItem = {
  name: "",
  rules: [
    {
      type: "required_software",
      softwareName: "",
      softwareVersion: "",
      versionOperator: "gte",
    },
  ],
  enforcementLevel: "monitor",
  checkIntervalMinutes: 60,
};
const createRuleTypeOptions = (): {
  value: RuleType;
  label: string;
}[] => [
  {
    value: "required_software",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.requiredSoftware",
    ),
  },
  {
    value: "prohibited_software",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.prohibitedSoftware",
    ),
  },
  {
    value: "disk_space_minimum",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.diskSpaceMinimum",
    ),
  },
  {
    value: "os_version",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.oSVersion",
    ),
  },
  {
    value: "registry_check",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.registryCheck",
    ),
  },
  {
    value: "config_check",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.configFileCheck",
    ),
  },
];
const createEnforcementOptions = (): {
  value: EnforcementLevel;
  label: string;
  description: string;
}[] => [
  {
    value: "monitor",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.monitorOnly",
    ),
    description: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.reportViolationsWithoutTakingAction",
    ),
  },
  {
    value: "warn",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.warn",
    ),
    description: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.notifyUsersAndLogComplianceWarnings",
    ),
  },
  {
    value: "enforce",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.enforce",
    ),
    description: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.automaticallyRemediateNonCompliance",
    ),
  },
];
// What a new disk space rule asks for: stored with the rule, not only shown.
const DEFAULT_MIN_GB = 10;
const createVersionOperators = () => [
  {
    value: "any",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.anyVersion",
    ),
  },
  {
    value: "eq",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.exact",
    ),
  },
  {
    value: "gte",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.minimum",
    ),
  },
  {
    value: "lte",
    label: i18n.t(
      "policies:configurationPolicies.featureTabs.complianceTab.maximum",
    ),
  },
];
const problemText = (problem: RuleProblem): string => {
  switch (problem) {
    case "version":
      return i18n.t(
        "policies:configurationPolicies.featureTabs.complianceTab.ruleVersionRequired",
      );
    case "number":
      return i18n.t(
        "policies:configurationPolicies.featureTabs.complianceTab.ruleNumberRequired",
      );
    case "script":
      return i18n.t(
        "policies:configurationPolicies.featureTabs.complianceTab.ruleScriptRequired",
      );
    default:
      return i18n.t(
        "policies:configurationPolicies.featureTabs.complianceTab.ruleValueRequired",
      );
  }
};
/** A stored text as the evaluator reads it: any other value counts as none. */
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const isIncomplete = (rule: ComplianceRule): boolean =>
  isRuleEntry(rule) && Object.keys(complianceRuleProblems(rule)).length > 0;
/** Under the field it is about; the field names it with aria-describedby. */
function FieldProblem({ id, problem }: { id: string; problem?: RuleProblem }) {
  if (!problem) return null;
  return (
    // `data-field-error`: a refused Save brings the shell to the field before it.
    <p id={`${id}-problem`} data-field-error role="alert" className="mt-1 text-xs text-destructive-ink">
      {problemText(problem)}
    </p>
  );
}
/** A stored script whose name was not stored with the rule: read by its id. */
function StoredScriptName({ scriptId }: { scriptId: string }) {
  const stored = useStoredName("/scripts", scriptId);
  if (stored.status === "loading") return <>{i18n.t("common:states.loading")}</>;
  if (stored.status === "known") return <EntityLink kind="script" id={scriptId} name={stored.name} />;
  return stored.missing ? (
    <>
      {i18n.t(
        "policies:configurationPolicies.featureTabs.storedChoice.notInList",
      )}
    </>
  ) : (
    <>
      {i18n.t(
        "policies:configurationPolicies.featureTabs.storedChoice.nameNotRead",
      )}
    </>
  );
}
const osTypes = ["windows", "macos", "linux", "any"];
function loadItems(
  existingLink: FeatureTabProps["existingLink"],
): ComplianceItem[] {
  const raw = existingLink?.inlineSettings as
    | Record<string, unknown>
    | null
    | undefined;
  if (!raw) return [];
  if (Array.isArray((raw as any).items)) {
    const items = (raw as any).items as (ComplianceItem & {
      remediationScriptId?: string;
    })[];
    return items.map((item) => {
      if (!Array.isArray(item.rules))
        item = { ...item, rules: [...defaultItem.rules] };
      if (item.remediationScriptId && item.rules.length > 0) {
        const hasAnyRemediation = item.rules.some(
          (r) => r?.remediation && r.remediation.type !== "none",
        );
        const first = item.rules.findIndex(isRuleEntry);
        // No rule to give the script to: it stays where it is stored.
        if (first < 0) return item;
        if (!hasAnyRemediation) {
          const rules = [...item.rules];
          rules[first] = {
            ...rules[first]!,
            remediation: { type: "script", scriptId: item.remediationScriptId },
          };
          const { remediationScriptId: _, ...rest } = item;
          return { ...rest, rules };
        }
      }
      const { remediationScriptId: _, ...rest } = item;
      return rest;
    });
  }
  if ((raw as any).rules) {
    const legacy = raw as unknown as Omit<ComplianceItem, "name"> & {
      remediationScriptId?: string;
    };
    const { remediationScriptId: _, ...rest } = legacy;
    const item = { ...rest, name: "Compliance Rule Set 1" };
    if (!Array.isArray(item.rules)) item.rules = [...defaultItem.rules];
    return [item];
  }
  return [];
}
function enforcementPill(level: EnforcementLevel) {
  const colors: Record<EnforcementLevel, string> = {
    monitor: "bg-primary",
    warn: "bg-warning-strong",
    enforce: "bg-destructive",
  };
  const opt = createEnforcementOptions().find((o) => o.value === level);
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium">
      <span
        className={`h-2 w-2 rounded-full ${colors[level] ?? "bg-muted-foreground"}`}
      />
      {opt?.label ?? level}
    </span>
  );
}
export default function ComplianceTab({
  policyId,
  existingLink,
  onLinkChanged,
  parentLink,
}: FeatureTabProps) {
  useTranslation("policies");
  const ruleTypeOptions = createRuleTypeOptions();
  const enforcementOptions = createEnforcementOptions();
  const versionOperators = createVersionOperators();
  const { save, remove, saving, error, clearError } = useFeatureLink(policyId);
  const isInherited = !!parentLink && !existingLink;
  const change = useChangeForPolicy(isInherited);
  const effectiveLink = existingLink ?? parentLink;
  const [items, setItems] = useState<ComplianceItem[]>(() =>
    loadItems(effectiveLink),
  );
  // A rule set is identified by (policy link, name) across saves: the
  // evaluator's state and the compliance alert key on it, so the API refuses
  // two rule sets with one name. Say so before the request, and drop the
  // message as soon as the names are distinct again.
  const duplicateNames = duplicateComplianceItemNames(items);
  const [showNameError, setShowNameError] = useState(false);
  const nameError =
    showNameError && duplicateNames.length > 0
      ? i18n.t(
          "policies:configurationPolicies.featureTabs.complianceTab.duplicateRuleSetName",
          {
            name:
              duplicateNames[0] ||
              i18n.t(
                "policies:configurationPolicies.featureTabs.complianceTab.untitledRuleSet",
              ),
          },
        )
      : undefined;
  // A rule without what it is checked against fails on every device, and a
  // remedy without a script never runs, so neither is saved. The marks go as soon as the fields are filled in.
  const [showRuleProblems, setShowRuleProblems] = useState(false);
  const firstIncompleteItem = items.findIndex((item) =>
    item.rules.some(isIncomplete),
  );
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);
  // An open rule set with marks of its own comes first: Save stays on it.
  const shownIncompleteItem =
    expandedIndex !== null && items[expandedIndex]?.rules.some(isIncomplete)
      ? expandedIndex
      : firstIncompleteItem;
  const rulesError =
    showRuleProblems && firstIncompleteItem >= 0
      ? i18n.t(
          "policies:configurationPolicies.featureTabs.complianceTab.rulesIncomplete",
          {
            name:
              items[shownIncompleteItem]!.name ||
              i18n.t(
                "policies:configurationPolicies.featureTabs.complianceTab.untitledRuleSet",
              ),
          },
        )
      : undefined;
  // The shell's markDirty, reached through a child bridge (see FeatureDirtyBridge).
  const markDirtyRef = useRef<() => void>(() => {});
  // A read-only viewer's body sits in a disabled fieldset, so the expand toggle
  // cannot be pressed: show every rule set's details unconditionally (#12469).
  const readOnly = useFeatureReadOnly();
  const idPrefix = useId();
  const nameInputRef = useRef<HTMLInputElement>(null);
  // Set when a refused Save opens a rule set: the focus is for the field that
  // lacks something, not for the name.
  const openedForProblem = useRef(false);
  const [scriptPickerRule, setScriptPickerRule] = useState<{
    itemIndex: number;
    ruleIndex: number;
  } | null>(null);
  const [dragIndex, setDragIndex] = useState<{
    item: number;
    rule: number;
  } | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<{
    item: number;
    rule: number;
  } | null>(null);
  useEffect(() => {
    setItems(loadItems(existingLink ?? parentLink));
  }, [existingLink, parentLink]);
  useEffect(() => {
    const forProblem = openedForProblem.current;
    openedForProblem.current = false;
    if (expandedIndex !== null && !forProblem) {
      const t = setTimeout(() => nameInputRef.current?.focus(), 50);
      return () => clearTimeout(t);
    }
  }, [expandedIndex]);
  const updateItem = (index: number, patch: Partial<ComplianceItem>) => {
    setItems((prev) =>
      prev.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    );
  };
  const updateRule = (
    itemIndex: number,
    ruleIndex: number,
    patch: Partial<ComplianceRule>,
  ) => {
    setItems((prev) =>
      prev.map((item, i) => {
        if (i !== itemIndex) return item;
        const rules = item.rules.map((r, ri) =>
          ri === ruleIndex ? { ...r, ...patch } : r,
        );
        return { ...item, rules };
      }),
    );
  };
  const addRule = (itemIndex: number) => {
    setItems((prev) =>
      prev.map((item, i) => {
        if (i !== itemIndex) return item;
        const ruleType: RuleType = "required_software";
        return {
          ...item,
          rules: [
            ...item.rules,
            {
              type: ruleType,
              softwareName: "",
              softwareVersion: "",
              versionOperator: "gte",
              remediation: { type: "none" },
            },
          ],
        };
      }),
    );
  };
  const removeRule = (itemIndex: number, ruleIndex: number) => {
    setItems((prev) =>
      prev.map((item, i) => {
        if (i !== itemIndex) return item;
        return {
          ...item,
          rules: item.rules.filter((_, ri) => ri !== ruleIndex),
        };
      }),
    );
  };
  const updateRemediation = (
    itemIndex: number,
    ruleIndex: number,
    remediation: RemediationAction,
  ) => {
    updateRule(itemIndex, ruleIndex, { remediation });
  };
  const handleScriptSelected = (script: SelectedScript) => {
    if (!scriptPickerRule) return;
    updateRemediation(scriptPickerRule.itemIndex, scriptPickerRule.ruleIndex, {
      type: "script",
      scriptId: script.id,
      scriptName: script.name,
    });
    setScriptPickerRule(null);
  };
  const handleDragStart = (itemIndex: number, ruleIndex: number) => {
    setDragIndex({ item: itemIndex, rule: ruleIndex });
  };
  const handleDragOver = (
    e: React.DragEvent,
    itemIndex: number,
    ruleIndex: number,
  ) => {
    e.preventDefault();
    if (dragIndex && dragIndex.item === itemIndex) {
      setDragOverIndex({ item: itemIndex, rule: ruleIndex });
    }
  };
  const handleDrop = (itemIndex: number, ruleIndex: number) => {
    if (!dragIndex || dragIndex.item !== itemIndex) return;
    if (dragIndex.rule === ruleIndex) return;
    // A drop fires no click or input event, so tell the shell (#12469).
    markDirtyRef.current();
    setItems((prev) =>
      prev.map((item, i) => {
        if (i !== itemIndex) return item;
        const rules = [...item.rules];
        const [moved] = rules.splice(dragIndex.rule, 1);
        rules.splice(ruleIndex, 0, moved);
        return { ...item, rules };
      }),
    );
    setDragIndex(null);
    setDragOverIndex(null);
  };
  const handleDragEnd = () => {
    setDragIndex(null);
    setDragOverIndex(null);
  };
  const addItem = () => {
    const ruleType: RuleType = "required_software";
    // The first "Compliance Rule Set <n>" not already in the list: after a
    // delete, `items.length + 1` can repeat a name that is still there, and
    // two rule sets with one name cannot be saved.
    const taken = new Set(items.map((item) => item.name));
    let n = items.length + 1;
    for (let i = 1; i <= items.length + 1; i++) {
      if (!taken.has(`Compliance Rule Set ${i}`)) {
        n = i;
        break;
      }
    }
    const newItem: ComplianceItem = {
      ...defaultItem,
      name: `Compliance Rule Set ${n}`,
      rules: [
        {
          ...defaultItem.rules[0],
          remediation: { type: "none" },
        },
      ],
    };
    setItems((prev) => [...prev, newItem]);
    setExpandedIndex(items.length);
  };
  const deleteItem = (index: number) => {
    setItems((prev) => prev.filter((_, i) => i !== index));
    if (expandedIndex === index) setExpandedIndex(null);
    else if (expandedIndex !== null && expandedIndex > index)
      setExpandedIndex(expandedIndex - 1);
  };
  const handleSave = async () => {
    clearError();
    if (duplicateNames.length > 0) {
      setShowNameError(true);
      return;
    }
    if (firstIncompleteItem >= 0) {
      setShowRuleProblems(true);
      if (expandedIndex !== shownIncompleteItem) {
        openedForProblem.current = true;
        setExpandedIndex(shownIncompleteItem);
      }
      return;
    }
    setShowRuleProblems(false);
    const result = await save(existingLink?.id ?? null, {
      featureType: "compliance",
      featurePolicyId: null, // #5080: inline settings — never stamp the parent CONFIG policy's own id here
      inlineSettings: { items },
    });
    if (result) onLinkChanged(result, "compliance");
  };
  const handleRemove = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
    if (ok) onLinkChanged(null, "compliance");
  };
  const handleRevert = async () => {
    if (!existingLink) return;
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
    if (ok) onLinkChanged(null, "compliance");
  };
  const meta = FEATURE_META.compliance;
  return (
    <EntityReads>
    <FeatureTabShell
      title={meta.label}
      description={meta.description}
      icon={<ClipboardCheck className="h-5 w-5" />}
      isConfigured={!!existingLink || isInherited}
      saving={saving}
      error={nameError ?? rulesError ?? error}
      onSave={handleSave}
      {...featureEditProps(existingLink, parentLink, { remove: handleRemove, reset: handleRevert })}
      isInherited={isInherited}
      {...change.shellProps}
    >
      <FeatureDirtyBridge markDirtyRef={markDirtyRef} />
      {/* Header with count + Add button */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.complianceTab.complianceRuleSets",
            )}
          </h3>
          {items.length > 0 && (
            <span className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-full bg-primary/10 px-1.5 text-xs font-medium text-primary-ink">
              {items.length}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={addItem}
          className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
        >
          <Plus className="h-4 w-4" />
          {i18n.t(
            "policies:configurationPolicies.featureTabs.complianceTab.addComplianceRule",
          )}
        </button>
      </div>

      {/* Empty state */}
      {items.length === 0 && (
        <div className="mt-4 rounded-md border border-dashed p-8 text-center">
          <ClipboardCheck className="mx-auto h-8 w-8 text-muted-foreground/50" />
          <p className="mt-2 text-sm text-muted-foreground">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.complianceTab.noComplianceRuleSetsConfiguredYet",
            )}
          </p>
          <button
            type="button"
            onClick={addItem}
            className="mt-3 inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus className="h-4 w-4" />
            {i18n.t(
              "policies:configurationPolicies.featureTabs.complianceTab.addComplianceRule2",
            )}
          </button>
        </div>
      )}

      {/* Item cards */}
      <div className="mt-3 space-y-2">
        {items.map((item, index) => {
          const isExpanded = readOnly || expandedIndex === index;
          const ruleCount = item.rules.filter(isRuleEntry).length;
          return (
            <div key={index} className="rounded-md border bg-muted/10">
              {/* Collapsed header */}
              <div className="flex items-center justify-between gap-2 pr-4">
                <button
                  type="button"
                  onClick={() => setExpandedIndex(isExpanded ? null : index)}
                  aria-expanded={isExpanded}
                  className="flex min-w-0 flex-1 items-center gap-3 py-3 pl-4 text-left"
                >
                  {isExpanded ? (
                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-muted-foreground" />
                  )}
                  <span className="text-sm font-medium">
                    {item.name ||
                      i18n.t(
                        "policies:configurationPolicies.featureTabs.complianceTab.untitledRuleSet",
                      )}
                  </span>
                  {enforcementPill(item.enforcementLevel)}
                  <span className="text-xs text-muted-foreground">
                    {i18n.t(
                      "policies:configurationPolicies.featureTabs.complianceTab.ruleCount",
                      { count: ruleCount },
                    )}
                  </span>
                  {showRuleProblems && item.rules.some(isIncomplete) && (
                    <span className="rounded-full border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive-ink">
                      {i18n.t(
                        "policies:configurationPolicies.featureTabs.complianceTab.ruleSetIncomplete",
                      )}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => deleteItem(index)}
                  aria-label={`${i18n.t("common:actions.delete")}: ${item.name || i18n.t("policies:configurationPolicies.featureTabs.complianceTab.untitledRuleSet")}`}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-destructive-ink hover:bg-destructive/10"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>

              {/* Expanded form */}
              {isExpanded && (
                <div className="border-t px-4 pb-4 pt-3 space-y-4">
                  {/* Name */}
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">
                      {i18n.t(
                        "policies:configurationPolicies.featureTabs.complianceTab.ruleSetName",
                      )}
                    </label>
                    <input
                      ref={nameInputRef}
                      value={item.name}
                      maxLength={COMPLIANCE_RULE_SET_NAME_MAX_LENGTH}
                      onChange={(e) =>
                        updateItem(index, { name: e.target.value })
                      }
                      placeholder={i18n.t(
                        "policies:configurationPolicies.featureTabs.complianceTab.eGRequiredSecuritySoftware",
                      )}
                      className="mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    />
                  </div>

                  {/* Rules */}
                  <div>
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-medium text-muted-foreground">
                        {i18n.t(
                          "policies:configurationPolicies.featureTabs.complianceTab.complianceRules",
                        )}
                      </label>
                      <button
                        type="button"
                        onClick={() => addRule(index)}
                        className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
                      >
                        <Plus className="h-3 w-3" />
                        {i18n.t(
                          "policies:configurationPolicies.featureTabs.complianceTab.addRule",
                        )}
                      </button>
                    </div>
                    <div className="mt-2 space-y-2">
                      {item.rules.map((rule, ri) => {
                        // Not a rule (a stored `null`): nothing to show, kept as it is.
                        if (!isRuleEntry(rule)) return null;
                        const ruleType = evaluatedRuleType(rule);
                        const osType = text(rule.osType).trim().toLowerCase() || "any";
                        const isDragOver =
                          dragOverIndex?.item === index &&
                          dragOverIndex?.rule === ri &&
                          dragIndex?.item === index &&
                          dragIndex?.rule !== ri;
                        const fieldId = (field: string) =>
                          `${idPrefix}-${index}-${ri}-${field}`;
                        const problems = showRuleProblems
                          ? complianceRuleProblems(rule)
                          : {};
                        const problemProps = (field: string) =>
                          problems[field]
                            ? {
                                "aria-invalid": true as const,
                                "aria-describedby": `${fieldId(field)}-problem`,
                              }
                            : {};
                        return (
                          <div
                            key={ri}
                            draggable
                            onDragStart={() => handleDragStart(index, ri)}
                            onDragOver={(e) => handleDragOver(e, index, ri)}
                            onDrop={() => handleDrop(index, ri)}
                            onDragEnd={handleDragEnd}
                            className={`rounded-md border bg-muted/20 p-3 ${isDragOver ? "border-primary/40" : ""}`}
                          >
                            <div className="flex items-start gap-2">
                              <div className="mt-4 flex cursor-grab items-center text-muted-foreground hover:text-foreground">
                                <GripVertical className="h-4 w-4" />
                              </div>
                              <div className="flex-1 space-y-2">
                                <div>
                                  <label
                                    htmlFor={fieldId("type")}
                                    className="text-xs font-medium text-muted-foreground"
                                  >
                                    {i18n.t(
                                      "policies:configurationPolicies.featureTabs.complianceTab.ruleType",
                                    )}
                                  </label>
                                  <select
                                    id={fieldId("type")}
                                    value={ruleType ?? ""}
                                    onChange={(e) => {
                                      const newType = e.target
                                        .value as RuleType;
                                      const patch: Partial<ComplianceRule> = {
                                        type: newType,
                                      };
                                      if (
                                        newType === "disk_space_minimum" &&
                                        minimumFreeGb(rule) === null
                                      )
                                        patch.minGb = DEFAULT_MIN_GB;
                                      updateRule(index, ri, patch);
                                    }}
                                    className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                  >
                                    {/* Not offered: a stored type the server does not know. */}
                                    {!ruleTypeOptions.some((o) => o.value === ruleType) && (
                                      <option value={ruleType ?? ""}>{ruleType ?? "–"}</option>
                                    )}
                                    {ruleTypeOptions.map((o) => (
                                      <option key={o.value} value={o.value}>
                                        {o.label}
                                      </option>
                                    ))}
                                  </select>
                                </div>

                                {/* Description (optional) */}
                                <div>
                                  <label
                                    htmlFor={fieldId("description")}
                                    className="text-xs font-medium text-muted-foreground"
                                  >
                                    {i18n.t(
                                      "policies:configurationPolicies.featureTabs.complianceTab.descriptionOptional",
                                    )}
                                  </label>
                                  <input
                                    id={fieldId("description")}
                                    value={text(rule.description)}
                                    onChange={(e) =>
                                      updateRule(index, ri, {
                                        description: e.target.value,
                                      })
                                    }
                                    placeholder={i18n.t(
                                      "policies:configurationPolicies.featureTabs.complianceTab.eGSOC2Requirement31A",
                                    )}
                                    className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                  />
                                </div>

                                {ruleType === "required_software" && (
                                  <div className="grid gap-2 sm:grid-cols-3">
                                    <div>
                                      <label
                                        htmlFor={fieldId("softwareName")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.softwareName",
                                        )}
                                      </label>
                                      <input
                                        id={fieldId("softwareName")}
                                        {...problemProps("softwareName")}
                                        value={text(rule.softwareName)}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            softwareName: e.target.value,
                                          })
                                        }
                                        placeholder={i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.eGCrowdStrikeFalcon",
                                        )}
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                      />
                                      <FieldProblem id={fieldId("softwareName")} problem={problems.softwareName} />
                                    </div>
                                    <div>
                                      <label
                                        htmlFor={fieldId("softwareVersion")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.version",
                                        )}
                                      </label>
                                      <input
                                        id={fieldId("softwareVersion")}
                                        {...problemProps("softwareVersion")}
                                        value={
                                          shownVersionOperator(rule.versionOperator) === "any"
                                            ? ""
                                            : text(rule.softwareVersion)
                                        }
                                        disabled={shownVersionOperator(rule.versionOperator) === "any"}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            softwareVersion: e.target.value,
                                          })
                                        }
                                        placeholder="7.0.0"
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm disabled:opacity-50"
                                      />
                                      <FieldProblem id={fieldId("softwareVersion")} problem={problems.softwareVersion} />
                                    </div>
                                    <div>
                                      <label
                                        htmlFor={fieldId("versionOperator")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.operator",
                                        )}
                                      </label>
                                      <select
                                        id={fieldId("versionOperator")}
                                        value={shownVersionOperator(rule.versionOperator)}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            versionOperator: e.target.value,
                                            ...(e.target.value === "any"
                                              ? { softwareVersion: "" }
                                              : {}),
                                          })
                                        }
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                      >
                                        {versionOperators.map((o) => (
                                          <option key={o.value} value={o.value}>
                                            {o.label}
                                          </option>
                                        ))}
                                      </select>
                                    </div>
                                  </div>
                                )}

                                {ruleType === "prohibited_software" && (
                                  <div>
                                    <label
                                      htmlFor={fieldId("prohibitedName")}
                                      className="text-xs font-medium text-muted-foreground"
                                    >
                                      {i18n.t(
                                        "policies:configurationPolicies.featureTabs.complianceTab.softwareName2",
                                      )}
                                    </label>
                                    <input
                                      id={fieldId("prohibitedName")}
                                      {...problemProps("prohibitedName")}
                                      value={text(rule.prohibitedName ?? rule.softwareName)}
                                      onChange={(e) =>
                                        updateRule(index, ri, {
                                          prohibitedName: e.target.value,
                                        })
                                      }
                                      placeholder={i18n.t(
                                        "policies:configurationPolicies.featureTabs.complianceTab.eGTeamViewer",
                                      )}
                                      className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                    />
                                    <FieldProblem id={fieldId("prohibitedName")} problem={problems.prohibitedName} />
                                  </div>
                                )}

                                {ruleType === "disk_space_minimum" && (
                                  <div className="grid gap-2 sm:grid-cols-2">
                                    <div>
                                      <label
                                        htmlFor={fieldId("minGb")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.minimumGB",
                                        )}
                                      </label>
                                      <input
                                        id={fieldId("minGb")}
                                        {...problemProps("minGb")}
                                        type="number"
                                        min={0}
                                        value={minimumFreeGb(rule) ?? ""}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            minGb:
                                              e.target.value === ""
                                                ? undefined
                                                : Number(e.target.value),
                                            diskSpaceGB: undefined,
                                          })
                                        }
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                      />
                                      <FieldProblem id={fieldId("minGb")} problem={problems.minGb} />
                                    </div>
                                    <div>
                                      <label
                                        htmlFor={fieldId("diskPath")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.pathOptional",
                                        )}
                                      </label>
                                      <input
                                        id={fieldId("diskPath")}
                                        value={text(rule.diskPath)}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            diskPath: e.target.value,
                                          })
                                        }
                                        placeholder={i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.cOr",
                                        )}
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                      />
                                    </div>
                                  </div>
                                )}

                                {ruleType === "os_version" && (
                                  <div className="grid gap-2 sm:grid-cols-2">
                                    <div>
                                      <label
                                        htmlFor={fieldId("osType")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.oSType",
                                        )}
                                      </label>
                                      <select
                                        id={fieldId("osType")}
                                        value={osType}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            osType: e.target.value,
                                          })
                                        }
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm capitalize"
                                      >
                                        {!osTypes.includes(osType) && (
                                          <option value={osType}>{osType}</option>
                                        )}
                                        {osTypes.map((t) => (
                                          <option key={t} value={t}>
                                            {t}
                                          </option>
                                        ))}
                                      </select>
                                    </div>
                                    <div>
                                      <label
                                        htmlFor={fieldId("minOsVersion")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.minimumVersion",
                                        )}
                                      </label>
                                      <input
                                        id={fieldId("minOsVersion")}
                                        value={text(rule.minOsVersion ?? rule.osMinVersion)}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            minOsVersion: e.target.value,
                                          })
                                        }
                                        placeholder="10.0.19045"
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                      />
                                    </div>
                                  </div>
                                )}

                                {ruleType === "registry_check" && (
                                  <div className="grid gap-2 sm:grid-cols-3">
                                    <div>
                                      <label
                                        htmlFor={fieldId("registryPath")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.registryPath",
                                        )}
                                      </label>
                                      <input
                                        id={fieldId("registryPath")}
                                        {...problemProps("registryPath")}
                                        value={text(rule.registryPath)}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            registryPath: e.target.value,
                                          })
                                        }
                                        placeholder={i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.hKLMSOFTWARE",
                                        )}
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                      />
                                      <FieldProblem id={fieldId("registryPath")} problem={problems.registryPath} />
                                    </div>
                                    <div>
                                      <label
                                        htmlFor={fieldId("registryValueName")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.valueName",
                                        )}
                                      </label>
                                      <input
                                        id={fieldId("registryValueName")}
                                        {...problemProps("registryValueName")}
                                        value={text(rule.registryValueName)}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            registryValueName: e.target.value,
                                          })
                                        }
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                      />
                                      <FieldProblem id={fieldId("registryValueName")} problem={problems.registryValueName} />
                                    </div>
                                    <div>
                                      <label
                                        htmlFor={fieldId("registryExpectedValue")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.expectedValue",
                                        )}
                                      </label>
                                      <input
                                        id={fieldId("registryExpectedValue")}
                                        value={text(rule.registryExpectedValue)}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            registryExpectedValue:
                                              e.target.value,
                                          })
                                        }
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                      />
                                    </div>
                                  </div>
                                )}

                                {ruleType === "config_check" && (
                                  <div className="grid gap-2 sm:grid-cols-3">
                                    <div>
                                      <label
                                        htmlFor={fieldId("configFilePath")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.filePath",
                                        )}
                                      </label>
                                      {/* The placeholder is a literal example
                                          filesystem path, not display copy —
                                          it must never be localized. */}
                                      <input
                                        id={fieldId("configFilePath")}
                                        {...problemProps("configFilePath")}
                                        value={text(rule.configFilePath)}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            configFilePath: e.target.value,
                                          })
                                        }
                                        placeholder="/etc/ssh/sshd_config"
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                      />
                                      <FieldProblem id={fieldId("configFilePath")} problem={problems.configFilePath} />
                                    </div>
                                    <div>
                                      <label
                                        htmlFor={fieldId("configKey")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.key",
                                        )}
                                      </label>
                                      <input
                                        id={fieldId("configKey")}
                                        {...problemProps("configKey")}
                                        value={text(rule.configKey)}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            configKey: e.target.value,
                                          })
                                        }
                                        placeholder={i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.permitRootLogin",
                                        )}
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                      />
                                      <FieldProblem id={fieldId("configKey")} problem={problems.configKey} />
                                    </div>
                                    <div>
                                      <label
                                        htmlFor={fieldId("configExpectedValue")}
                                        className="text-xs font-medium text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.expectedValue2",
                                        )}
                                      </label>
                                      <input
                                        id={fieldId("configExpectedValue")}
                                        value={text(rule.configExpectedValue)}
                                        onChange={(e) =>
                                          updateRule(index, ri, {
                                            configExpectedValue: e.target.value,
                                          })
                                        }
                                        placeholder={i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.no",
                                        )}
                                        className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                      />
                                    </div>
                                  </div>
                                )}

                                {/* Per-rule Remediation */}
                                <div className="mt-2 space-y-2">
                                  <label className="text-xs font-medium text-muted-foreground">
                                    {i18n.t(
                                      "policies:configurationPolicies.featureTabs.complianceTab.remediationAction",
                                    )}
                                  </label>
                                  <div className="flex flex-wrap gap-2">
                                    <label
                                      className={`relative has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring flex cursor-pointer items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition ${
                                        !rule.remediation ||
                                        rule.remediation.type === "none"
                                          ? "border-primary/40 bg-primary/10 text-primary-ink"
                                          : "border-muted text-muted-foreground hover:text-foreground"
                                      }`}
                                    >
                                      <input
                                        type="radio"
                                        name={`remediation-${index}-${ri}`}
                                        checked={
                                          !rule.remediation ||
                                          rule.remediation.type === "none"
                                        }
                                        onChange={() =>
                                          updateRemediation(index, ri, {
                                            type: "none",
                                          })
                                        }
                                        className="sr-only"
                                      />
                                      {i18n.t("common:labels.none")}
                                    </label>
                                    <label
                                      className={`relative has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring flex cursor-pointer items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition ${
                                        rule.remediation?.type === "script"
                                          ? "border-primary/40 bg-primary/10 text-primary-ink"
                                          : "border-muted text-muted-foreground hover:text-foreground"
                                      }`}
                                    >
                                      <input
                                        type="radio"
                                        name={`remediation-${index}-${ri}`}
                                        checked={
                                          rule.remediation?.type === "script"
                                        }
                                        aria-describedby={problems.remediation && `${fieldId("remediation")}-problem`}
                                        onChange={() =>
                                          updateRemediation(index, ri, {
                                            type: "script",
                                            scriptId: "",
                                          })
                                        }
                                        className="sr-only"
                                      />
                                      <FileCode className="h-3.5 w-3.5" />
                                      {i18n.t(
                                        "policies:configurationPolicies.featureTabs.complianceTab.runScript",
                                      )}
                                    </label>
                                    {/* Nothing carries out this remedy, so it
                                        is shown only while a stored rule has it. */}
                                    {rule.remediation?.type ===
                                      "software_deploy" && (
                                      <label className="relative has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring flex items-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-3 py-1.5 text-xs font-medium text-primary-ink">
                                        <input
                                          type="radio"
                                          name={`remediation-${index}-${ri}`}
                                          checked
                                          readOnly
                                          className="sr-only"
                                        />
                                        <Package className="h-3.5 w-3.5" />
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.deploySoftware",
                                        )}
                                      </label>
                                    )}
                                  </div>

                                  {/* Script picker display */}
                                  {rule.remediation?.type === "script" && (
                                    <div>
                                      {rule.remediation.scriptName || rule.remediation.scriptId ? (
                                        <div className="flex items-center gap-2">
                                          <span className="inline-flex items-center gap-1.5 rounded-full border bg-muted/30 px-3 py-1 text-xs font-medium">
                                            <FileCode className="h-3 w-3" />
                                            {rule.remediation.scriptName && rule.remediation.scriptId ? (
                                              <EntityLink kind="script" id={rule.remediation.scriptId} name={rule.remediation.scriptName} />
                                            ) : rule.remediation.scriptName || (
                                              <StoredScriptName scriptId={rule.remediation.scriptId} />
                                            )}
                                          </span>
                                          <button
                                            type="button"
                                            aria-describedby={problems.remediation && `${fieldId("remediation")}-problem`}
                                            onClick={() =>
                                              setScriptPickerRule({
                                                itemIndex: index,
                                                ruleIndex: ri,
                                              })
                                            }
                                            className="text-xs text-primary hover:underline"
                                          >
                                            {i18n.t(
                                              "policies:configurationPolicies.featureTabs.complianceTab.change",
                                            )}
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              updateRemediation(index, ri, {
                                                type: "script",
                                                scriptId: "",
                                              })
                                            }
                                            className="text-xs text-destructive-ink hover:underline"
                                          >
                                            <Trash2 className="h-3 w-3" />
                                          </button>
                                        </div>
                                      ) : (
                                        <button
                                          type="button"
                                          aria-describedby={problems.remediation && `${fieldId("remediation")}-problem`}
                                          onClick={() =>
                                            setScriptPickerRule({
                                              itemIndex: index,
                                              ruleIndex: ri,
                                            })
                                          }
                                          className="w-full rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground hover:border-primary/40 hover:text-primary"
                                        >
                                          {i18n.t(
                                            "policies:configurationPolicies.featureTabs.complianceTab.selectARemediationScript",
                                          )}
                                        </button>
                                      )}
                                      <FieldProblem id={fieldId("remediation")} problem={problems.remediation} />
                                      {/* What triggerConfigPolicyRemediation in the API asks for. */}
                                      <p
                                        data-testid="compliance-script-condition"
                                        className="mt-2 text-xs text-muted-foreground"
                                      >
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.scriptRunsOnlyIf",
                                          {
                                            enforce: i18n.t(
                                              "policies:configurationPolicies.featureTabs.complianceTab.enforce",
                                            ),
                                          },
                                        )}
                                      </p>
                                    </div>
                                  )}

                                  {rule.remediation?.type ===
                                    "software_deploy" && (
                                    <div
                                      data-testid="compliance-remedy-unavailable"
                                      className="flex flex-wrap items-center gap-2 text-xs"
                                    >
                                      {rule.remediation.catalogName && (
                                        <span className="inline-flex items-center gap-1.5 rounded-full border bg-muted/30 px-3 py-1 font-medium">
                                          <Package className="h-3 w-3" />
                                          {rule.remediation.catalogName}
                                        </span>
                                      )}
                                      <span className="text-warning-ink">
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.complianceTab.notAvailableYetOnlyReports",
                                        )}
                                      </span>
                                    </div>
                                  )}
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => removeRule(index, ri)}
                                disabled={ruleCount <= 1}
                                className="mt-4 flex h-8 w-8 items-center justify-center rounded-md text-destructive-ink hover:bg-muted disabled:opacity-50"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Enforcement Level */}
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">
                      {i18n.t(
                        "policies:configurationPolicies.featureTabs.complianceTab.enforcementLevel",
                      )}
                    </label>
                    <div className="mt-1.5 grid gap-2 sm:grid-cols-3">
                      {enforcementOptions.map((opt) => (
                        <label
                          key={opt.value}
                          className={`relative has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring flex cursor-pointer flex-col gap-1 rounded-md border p-3 text-sm transition ${
                            item.enforcementLevel === opt.value
                              ? "border-primary/40 bg-primary/10 text-primary-ink"
                              : "border-muted text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <input
                            type="radio"
                            name={`enforcement-${index}`}
                            value={opt.value}
                            checked={item.enforcementLevel === opt.value}
                            onChange={() =>
                              updateItem(index, { enforcementLevel: opt.value })
                            }
                            className="sr-only"
                          />
                          <span className="font-medium text-foreground">
                            {opt.label}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {opt.description}
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>

                  {/* Check interval */}
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">
                      {i18n.t(
                        "policies:configurationPolicies.featureTabs.complianceTab.checkIntervalMinutes",
                      )}
                    </label>
                    <NumberInput
                      min={1}
                      max={10080}
                      value={item.checkIntervalMinutes}
                      onValueChange={(n) => updateItem(index, { checkIntervalMinutes: n })}
                      className="mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <RemediationScriptPicker
        isOpen={!!scriptPickerRule}
        onClose={() => setScriptPickerRule(null)}
        onSelect={handleScriptSelected}
      />
    </FeatureTabShell>
    </EntityReads>
  );
}
