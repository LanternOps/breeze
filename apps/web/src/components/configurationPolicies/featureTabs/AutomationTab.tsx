import { useState, useEffect, useRef } from "react";
import {
  Zap,
  Plus,
  Trash2,
  ChevronDown,
  ChevronRight,
  Clock,
  Radio,
  Hand,
  AlertTriangle,
} from "lucide-react";
import type { FeatureTabProps } from "./types";
import { FEATURE_META } from "./types";
import { useFeatureLink } from "./useFeatureLink";
import { useFeatureReadOnly } from "./featureEditing";
import FeatureTabShell from "./FeatureTabShell";
import { useChangeForPolicy } from "./useChangeForPolicy";
import { featureEditProps } from "./featureEditAction";
import InlineEntityPicker from "./InlineEntityPicker";
import TimezoneSelect from "@/components/shared/TimezoneSelect";
import HashLink from "@/components/shared/HashLink";
import AutomationRunHistory, {
  type RunHistorySource,
} from "@/components/automations/AutomationRunHistory";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import {
  POLICY_AUTOMATION_EVENT_TYPES,
  type PolicyAutomationEventType,
} from "@breeze/shared";
type TriggerType = "schedule" | "event" | "manual";
type ActionType =
  | "run_script"
  | "send_notification"
  | "create_alert"
  | "execute_command"
  | "deploy_software";
type OnFailure = "stop" | "continue" | "notify";
type Action = {
  type: ActionType;
  scriptId?: string;
  command?: string;
  alertSeverity?: string;
  alertMessage?: string;
  notificationChannelId?: string;
  catalogId?: string;
};
type AutomationItem = {
  /** Assigned by the API when the item is first saved; names its run history. */
  itemKey?: string;
  name: string;
  enabled: boolean;
  triggerType: TriggerType;
  cronExpression: string;
  timezone: string;
  eventType: string;
  actions: Action[];
  onFailure: OnFailure;
};
const defaultItem: AutomationItem = {
  name: "",
  enabled: true,
  triggerType: "schedule",
  cronExpression: "0 */6 * * *",
  timezone: "UTC",
  eventType: "",
  actions: [{ type: "run_script" }],
  onFailure: "stop",
};
const triggerOptions: {
  value: TriggerType;
  labelKey: string;
  icon: React.ReactNode;
}[] = [
  {
    value: "schedule",
    labelKey: "configurationPolicies.featureTabs.automationTab.schedule",
    icon: <Clock className="h-3.5 w-3.5" />,
  },
  {
    value: "event",
    labelKey: "configurationPolicies.featureTabs.automationTab.event",
    icon: <Radio className="h-3.5 w-3.5" />,
  },
  {
    value: "manual",
    labelKey: "configurationPolicies.featureTabs.automationTab.manual",
    icon: <Hand className="h-3.5 w-3.5" />,
  },
];
const actionTypeOptions: {
  value: ActionType;
  labelKey: string;
}[] = [
  {
    value: "run_script",
    labelKey: "configurationPolicies.featureTabs.automationTab.runScript",
  },
  {
    value: "send_notification",
    labelKey: "configurationPolicies.featureTabs.automationTab.sendNotification",
  },
  {
    value: "create_alert",
    labelKey: "configurationPolicies.featureTabs.automationTab.createAlert",
  },
  {
    value: "execute_command",
    labelKey: "configurationPolicies.featureTabs.automationTab.executeCommand",
  },
  {
    value: "deploy_software",
    labelKey: "configurationPolicies.featureTabs.automationTab.deploySoftware",
  },
];
const onFailureOptions: {
  value: OnFailure;
  labelKey: string;
  descriptionKey: string;
}[] = [
  {
    value: "stop",
    labelKey: "configurationPolicies.featureTabs.automationTab.stop",
    descriptionKey: "configurationPolicies.featureTabs.automationTab.haltExecutionOnFirstFailure",
  },
  {
    value: "continue",
    labelKey: "configurationPolicies.featureTabs.automationTab.continue",
    descriptionKey: "configurationPolicies.featureTabs.automationTab.skipFailedStepAndContinue",
  },
  {
    value: "notify",
    labelKey: "configurationPolicies.featureTabs.automationTab.notify",
    descriptionKey: "configurationPolicies.featureTabs.automationTab.continueAndSendANotification",
  },
];
const cronPresets = [
  {
    labelKey: "configurationPolicies.featureTabs.automationTab.every5Min",
    value: "*/5 * * * *",
  },
  {
    labelKey: "configurationPolicies.featureTabs.automationTab.everyHour",
    value: "0 * * * *",
  },
  {
    labelKey: "configurationPolicies.featureTabs.automationTab.every6Hours",
    value: "0 */6 * * *",
  },
  {
    labelKey: "configurationPolicies.featureTabs.automationTab.dailyAtMidnight",
    value: "0 0 * * *",
  },
  {
    labelKey: "configurationPolicies.featureTabs.automationTab.weekdaysAt9am",
    value: "0 9 * * 1-5",
  },
  {
    labelKey: "configurationPolicies.featureTabs.automationTab.weeklySunday",
    value: "0 0 * * 0",
  },
];
// Offered event types come from the shared published-only list (#12710); the
// Record type makes a new entry there fail to compile until it has a label.
const eventTypeLabelKeys: Record<PolicyAutomationEventType, string> = {
  "device.offline":
    "configurationPolicies.featureTabs.automationTab.deviceOffline",
  "device.online":
    "configurationPolicies.featureTabs.automationTab.deviceOnline",
  "device.enrolled":
    "configurationPolicies.featureTabs.automationTab.deviceEnrolled",
  "alert.triggered":
    "configurationPolicies.featureTabs.automationTab.alertTriggered",
  "alert.resolved":
    "configurationPolicies.featureTabs.automationTab.alertResolved",
};
const eventTypes = POLICY_AUTOMATION_EVENT_TYPES.map((value) => ({
  value,
  labelKey: eventTypeLabelKeys[value],
}));
// The field each action type must carry; mirrors the API's save-time check
// (normalizeAutomationActions), so a gap here is a 400 there (#13623).
const requiredActionField: Record<
  ActionType,
  { key: keyof Action; labelKey: string }
> = {
  run_script: {
    key: "scriptId",
    labelKey: "configurationPolicies.featureTabs.automationTab.script",
  },
  send_notification: {
    key: "notificationChannelId",
    labelKey: "configurationPolicies.featureTabs.automationTab.notificationChannel",
  },
  create_alert: {
    key: "alertMessage",
    labelKey: "configurationPolicies.featureTabs.automationTab.message",
  },
  execute_command: {
    key: "command",
    labelKey: "configurationPolicies.featureTabs.automationTab.command",
  },
  deploy_software: {
    key: "catalogId",
    labelKey: "configurationPolicies.featureTabs.automationTab.software",
  },
};
// Spellings the API also accepts for a stored action (written via the API or AI
// tools); the form only authors the canonical key.
const actionFieldAliases: Partial<Record<ActionType, string[]>> = {
  run_script: ["script_id"],
  send_notification: ["channelId", "notification_channel_id"],
  create_alert: ["message"],
  deploy_software: ["catalog_id"],
};
function isActionIncomplete(action: Action): boolean {
  const required = requiredActionField[action.type];
  if (!required) return false;
  // The API accepts a restart_service command without a command string.
  if (
    action.type === "execute_command" &&
    (action as { kind?: unknown }).kind === "restart_service"
  )
    return false;
  const record = action as Record<string, unknown>;
  return ![required.key as string, ...(actionFieldAliases[action.type] ?? [])].some(
    (key) => typeof record[key] === "string" && (record[key] as string).trim() !== "",
  );
}
function normalizeItem(item: AutomationItem): AutomationItem {
  if (!Array.isArray(item.actions))
    return { ...item, actions: [...defaultItem.actions] };
  return item;
}
function loadItems(
  existingLink: FeatureTabProps["existingLink"],
): AutomationItem[] {
  const raw = existingLink?.inlineSettings as
    | Record<string, unknown>
    | null
    | undefined;
  if (!raw) return [];
  if (Array.isArray((raw as any).items)) {
    return ((raw as any).items as AutomationItem[]).map(normalizeItem);
  }
  // Legacy single-item format
  if ((raw as any).triggerType) {
    const legacy = raw as unknown as Omit<AutomationItem, "name">;
    return [normalizeItem({ ...legacy, name: "Automation 1" })];
  }
  return [];
}
function triggerSummary(item: AutomationItem): string {
  if (item.triggerType === "schedule") {
    const tz =
      item.timezone && item.timezone !== "UTC" ? ` (${item.timezone})` : "";
    return (item.cronExpression || "No schedule") + tz;
  }
  if (item.triggerType === "event") return item.eventType || "No event";
  return "Manual";
}
// The API's refusal code for a save that adds or changes a device-acting
// automation without devices:execute (automationExecuteGate.ts).
const EXECUTE_REQUIRED = "AUTOMATION_EXECUTE_REQUIRED";
export default function AutomationTab({
  policyId,
  existingLink,
  onLinkChanged,
  parentLink,
}: FeatureTabProps) {
  const { t } = useTranslation("policies");
  const { save, remove, saving, error, errorDetail, clearError } =
    useFeatureLink(policyId);
  // An automation that runs a script or command or deploys software needs
  // devices:execute + MFA; the API decides and this tab explains its refusal.
  const executeRequired = errorDetail?.code === EXECUTE_REQUIRED;
  // Which write the refusal answers: a Reset to parent / Remove is refused when
  // it would revert to the parent's device-acting automations (#13622), and
  // the save copy ("you can still remove them") would contradict that.
  const [lastWrite, setLastWrite] = useState<"save" | "remove">("save");
  const isInherited = !!parentLink && !existingLink;
  const change = useChangeForPolicy(isInherited);
  const effectiveLink = existingLink ?? parentLink;
  const [items, setItems] = useState<AutomationItem[]>(() =>
    loadItems(effectiveLink),
  );
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);
  // Set by a Save that was blocked by an incomplete action (#13623).
  const [showValidation, setShowValidation] = useState(false);
  const [historySource, setHistorySource] = useState<RunHistorySource | null>(null);
  // A read-only viewer's body sits in a disabled fieldset, so the expand toggle
  // cannot be pressed: show every automation's details unconditionally (#12469).
  const readOnly = useFeatureReadOnly();
  const nameInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setItems(loadItems(existingLink ?? parentLink));
  }, [existingLink, parentLink]);
  useEffect(() => {
    if (expandedIndex !== null) {
      const t = setTimeout(() => nameInputRef.current?.focus(), 50);
      return () => clearTimeout(t);
    }
  }, [expandedIndex]);
  const updateItem = (index: number, patch: Partial<AutomationItem>) => {
    setItems((prev) =>
      prev.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    );
  };
  const updateAction = (
    itemIndex: number,
    actionIndex: number,
    patch: Partial<Action>,
  ) => {
    setItems((prev) =>
      prev.map((item, i) => {
        if (i !== itemIndex) return item;
        const actions = item.actions.map((a, ai) =>
          ai === actionIndex ? { ...a, ...patch } : a,
        );
        return { ...item, actions };
      }),
    );
  };
  // Replace the action with a clean object that carries only the new type, so
  // stale fields from a previously selected action type are not emitted.
  const changeActionType = (
    itemIndex: number,
    actionIndex: number,
    type: ActionType,
  ) => {
    setItems((prev) =>
      prev.map((item, i) => {
        if (i !== itemIndex) return item;
        const actions = item.actions.map((a, ai) =>
          ai === actionIndex ? { type } : a,
        );
        return { ...item, actions };
      }),
    );
  };
  const addAction = (itemIndex: number) => {
    setItems((prev) =>
      prev.map((item, i) => {
        if (i !== itemIndex) return item;
        return {
          ...item,
          actions: [...item.actions, { type: "run_script" as ActionType }],
        };
      }),
    );
  };
  const removeAction = (itemIndex: number, actionIndex: number) => {
    setItems((prev) =>
      prev.map((item, i) => {
        if (i !== itemIndex) return item;
        return {
          ...item,
          actions: item.actions.filter((_, ai) => ai !== actionIndex),
        };
      }),
    );
  };
  const addItem = () => {
    const newItem: AutomationItem = {
      ...defaultItem,
      name: `Automation ${items.length + 1}`,
      actions: [{ ...defaultItem.actions[0] }],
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
    setLastWrite("save");
    const firstInvalid = items.findIndex(
      (item) => item.actions.length === 0 || item.actions.some(isActionIncomplete),
    );
    if (firstInvalid !== -1) {
      setShowValidation(true);
      setExpandedIndex(firstInvalid);
      return;
    }
    setShowValidation(false);
    const result = await save(existingLink?.id ?? null, {
      featureType: "automation",
      featurePolicyId: null, // #5080: inline settings — never stamp the parent CONFIG policy's own id here
      inlineSettings: { items },
    });
    if (result) onLinkChanged(result, "automation");
  };
  const handleRemove = async () => {
    if (!existingLink) return;
    setLastWrite("remove");
    const ok = await remove(existingLink.id);
    if (ok) onLinkChanged(null, "automation");
  };
  const handleRevert = async () => {
    if (!existingLink) return;
    setLastWrite("remove");
    const ok = await remove(existingLink.id);
    if (ok) onLinkChanged(null, "automation");
  };
  // Run history is a read, so it is an anchor: a viewer's body is a disabled
  // fieldset, which disables buttons but not links.
  const historyLink = (
    source: RunHistorySource,
    label: string,
    testId: string,
    ariaLabel?: string,
  ) => (
    <HashLink
      hash="automation"
      data-testid={testId}
      data-feature-dirty-ignore
      aria-label={ariaLabel}
      // Vetoes the navigation: the link opens a dialog on this tab.
      onClick={(event) => {
        event.preventDefault();
        setHistorySource(source);
      }}
      className="pointer-events-auto shrink-0 text-xs font-medium text-primary hover:underline"
    >
      {label}
    </HashLink>
  );
  const meta = FEATURE_META.automation;
  return (
    <>
    <FeatureTabShell
      title={meta.label}
      description={meta.description}
      icon={<Zap className="h-5 w-5" />}
      isConfigured={!!existingLink || isInherited}
      saving={saving}
      error={executeRequired ? undefined : error}
      onSave={handleSave}
      {...featureEditProps(existingLink, parentLink, { remove: handleRemove, reset: handleRevert })}
      isInherited={isInherited}
      {...change.shellProps}
    >
      {executeRequired && (
        <div
          role="alert"
          data-testid="automation-execute-required"
          className="mb-4 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <p>
            {lastWrite === "remove"
              ? t("configurationPolicies.featureTabs.automationTab.revertExecuteRequired")
              : t("configurationPolicies.featureTabs.automationTab.executeRequired")}
          </p>
        </div>
      )}
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.automationTab.automations",
            )}
          </h3>
          {items.length > 0 && (
            <span className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-full bg-primary/10 px-1.5 text-xs font-medium text-primary">
              {items.length}
            </span>
          )}
        </div>
        <div className="flex items-center gap-3">
          {policyId &&
            !!effectiveLink &&
            historyLink(
              { kind: "config_policy", policyId },
              t("configurationPolicies.featureTabs.automationTab.allRuns"),
              "automation-all-runs",
            )}
        <button
          type="button"
          onClick={addItem}
          className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
        >
          <Plus className="h-4 w-4" />
          {i18n.t(
            "policies:configurationPolicies.featureTabs.automationTab.addAutomation",
          )}
        </button>
        </div>
      </div>

      {/* Empty state */}
      {items.length === 0 && (
        <div className="mt-4 rounded-md border border-dashed p-8 text-center">
          <Zap className="mx-auto h-8 w-8 text-muted-foreground/50" />
          <p className="mt-2 text-sm text-muted-foreground">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.automationTab.noAutomationsConfiguredYet",
            )}
          </p>
          <button
            type="button"
            onClick={addItem}
            className="mt-3 inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus className="h-4 w-4" />
            {i18n.t(
              "policies:configurationPolicies.featureTabs.automationTab.addAutomation2",
            )}
          </button>
        </div>
      )}

      {/* Item cards */}
      <div className="mt-3 space-y-2">
        {items.map((item, index) => {
          const isExpanded = readOnly || expandedIndex === index;
          return (
            <div key={index} className="rounded-md border bg-muted/10">
              {/* Collapsed header.
                  The expand control and the delete control are SIBLINGS inside
                  a plain <div>, not nested. A <button> inside a <button> is
                  invalid HTML that React flags as a hydration hazard, and it
                  made a click on delete bubble to the expand handler — so
                  deleting a row also toggled it. The `e.stopPropagation()` that
                  used to hide that was load-bearing: remove it and the bug
                  reappears. Siblings mean there is nothing to stop. */}
              <div className="flex w-full items-center justify-between pr-4">
                {/* The padding lives on the BUTTON, not the wrapper. Putting it
                    on the inert wrapper shrinks the disclosure hit target to
                    the text height and leaves the surrounding padding dead —
                    the old markup had a full-row target and this must keep it.
                    `self-stretch` gives it the full header height. */}
                <button
                  type="button"
                  onClick={() => setExpandedIndex(isExpanded ? null : index)}
                  aria-expanded={isExpanded}
                  className="flex flex-1 items-center gap-3 self-stretch py-3 pl-4 text-left"
                >
                  {isExpanded ? (
                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-muted-foreground" />
                  )}
                  <span className="text-sm font-medium">
                    {item.name ||
                      i18n.t(
                        "policies:configurationPolicies.featureTabs.automationTab.untitledAutomation",
                      )}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium">
                    {
                      triggerOptions.find((option) => option.value === item.triggerType)
                        ?.icon
                    }
                    {
                      t(/* i18n-dynamic */ triggerOptions.find((option) => option.value === item.triggerType)!.labelKey)
                    }
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {triggerSummary(item)}
                  </span>
                  {!item.enabled && (
                    <span className="rounded-full border border-yellow-500/40 bg-yellow-500/10 px-2 py-0.5 text-xs font-medium text-yellow-700">
                      {i18n.t("common:states.disabled")}
                    </span>
                  )}
                </button>
                {policyId && item.itemKey &&
                  historyLink(
                    {
                      kind: "config_policy_item",
                      policyId,
                      itemKey: item.itemKey,
                      itemName: item.name,
                    },
                    t("configurationPolicies.featureTabs.automationTab.runHistory"),
                    `automation-item-run-history-${index}`,
                    `${t("configurationPolicies.featureTabs.automationTab.runHistory")}: ${item.name}`,
                  )}
                <button
                  type="button"
                  onClick={() => deleteItem(index)}
                  // Row-qualified, matching ConfigPolicyList: a bare "Delete"
                  // leaves every row's button identical in a screen-reader
                  // button list.
                  aria-label={`${i18n.t("common:actions.delete")}: ${
                    item.name ||
                    i18n.t(
                      "policies:configurationPolicies.featureTabs.automationTab.untitledAutomation",
                    )
                  }`}
                  className="ml-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-destructive hover:bg-destructive/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* Expanded form */}
              {isExpanded && (
                <div className="border-t px-4 pb-4 pt-3 space-y-4">
                  {/* Name + Enabled */}
                  <div className="flex items-end gap-4">
                    <div className="flex-1">
                      <label className="text-xs font-medium text-muted-foreground">
                        {i18n.t(
                          "policies:configurationPolicies.featureTabs.automationTab.automationName",
                        )}
                      </label>
                      <input
                        ref={nameInputRef}
                        value={item.name}
                        onChange={(e) =>
                          updateItem(index, { name: e.target.value })
                        }
                        placeholder={i18n.t(
                          "policies:configurationPolicies.featureTabs.automationTab.eGDailyDiskCleanup",
                        )}
                        className="mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      />
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer pb-1">
                      <input
                        type="checkbox"
                        checked={item.enabled}
                        onChange={(e) =>
                          updateItem(index, { enabled: e.target.checked })
                        }
                        className="h-4 w-4 rounded border-muted"
                      />
                      <span className="text-sm">
                        {i18n.t("common:states.enabled")}
                      </span>
                    </label>
                  </div>

                  {/* Trigger Type */}
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">
                      {i18n.t(
                        "policies:configurationPolicies.featureTabs.automationTab.trigger",
                      )}
                    </label>
                    <div className="mt-1.5 flex flex-wrap gap-2">
                      {triggerOptions.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() =>
                            updateItem(index, { triggerType: opt.value })
                          }
                          className={`flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium transition ${
                            item.triggerType === opt.value
                              ? "border-primary bg-primary/10 text-foreground"
                              : "border-muted bg-background text-muted-foreground hover:bg-muted"
                          }`}
                        >
                          {opt.icon}
                          {t(/* i18n-dynamic */ opt.labelKey)}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Schedule config */}
                  {item.triggerType === "schedule" && (
                    <div className="space-y-3">
                      <div>
                        <label className="text-xs font-medium text-muted-foreground">
                          {i18n.t(
                            "policies:configurationPolicies.featureTabs.automationTab.cronExpression",
                          )}
                        </label>
                        <input
                          value={item.cronExpression}
                          onChange={(e) =>
                            updateItem(index, {
                              cronExpression: e.target.value,
                            })
                          }
                          placeholder="0 */6 * * *"
                          className="mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm font-mono focus:outline-hidden focus:ring-2 focus:ring-ring"
                        />
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {cronPresets.map((preset) => (
                            <button
                              key={preset.value}
                              type="button"
                              onClick={() =>
                                updateItem(index, {
                                  cronExpression: preset.value,
                                })
                              }
                              className={`rounded-md border px-2 py-1 text-xs transition ${
                                item.cronExpression === preset.value
                                  ? "border-primary bg-primary/10 text-foreground"
                                  : "text-muted-foreground hover:bg-muted"
                              }`}
                            >
                              {t(/* i18n-dynamic */ preset.labelKey)}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div>
                        <label
                          htmlFor={`automation-timezone-${index}`}
                          className="text-xs font-medium text-muted-foreground"
                        >
                          {i18n.t(
                            "policies:configurationPolicies.featureTabs.automationTab.timezone",
                          )}
                        </label>
                        <div className="mt-1">
                          <TimezoneSelect
                            id={`automation-timezone-${index}`}
                            label={i18n.t(
                              "policies:configurationPolicies.featureTabs.automationTab.timezone",
                            )}
                            value={item.timezone || "UTC"}
                            onChange={(timezone) =>
                              updateItem(index, { timezone })
                            }
                            testId={`automation-timezone-${index}`}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Event config */}
                  {item.triggerType === "event" && (
                    <div>
                      <label className="text-xs font-medium text-muted-foreground">
                        {i18n.t(
                          "policies:configurationPolicies.featureTabs.automationTab.eventType",
                        )}
                      </label>
                      <select
                        value={item.eventType}
                        onChange={(e) =>
                          updateItem(index, { eventType: e.target.value })
                        }
                        className="mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm"
                      >
                        <option value="">
                          {i18n.t(
                            "policies:configurationPolicies.featureTabs.automationTab.selectEvent",
                          )}
                        </option>
                        {item.eventType &&
                          !eventTypes.some((e) => e.value === item.eventType) && (
                            <option value={item.eventType}>
                              {item.eventType}
                            </option>
                          )}
                        {eventTypes.map((e) => (
                          <option key={e.value} value={e.value}>
                            {t(/* i18n-dynamic */ e.labelKey)}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {/* Actions */}
                  <div>
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-medium text-muted-foreground">
                        {i18n.t("common:labels.actions")}
                      </label>
                      <button
                        type="button"
                        onClick={() => addAction(index)}
                        className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
                      >
                        <Plus className="h-3 w-3" />
                        {i18n.t(
                          "policies:configurationPolicies.featureTabs.automationTab.addAction",
                        )}
                      </button>
                    </div>
                    <div className="mt-2 space-y-2">
                      {item.actions.map((action, ai) => (
                        <div
                          key={ai}
                          className="rounded-md border bg-muted/20 p-3"
                        >
                          <div className="flex items-start gap-2">
                            <div className="flex-1 space-y-2">
                              <div>
                                <label className="text-xs font-medium text-muted-foreground">
                                  {i18n.t(
                                    "policies:configurationPolicies.featureTabs.automationTab.actionType",
                                  )}
                                </label>
                                <select
                                  value={action.type}
                                  onChange={(e) =>
                                    changeActionType(
                                      index,
                                      ai,
                                      e.target.value as ActionType,
                                    )
                                  }
                                  className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                >
                                  {actionTypeOptions.map((o) => (
                                    <option key={o.value} value={o.value}>
                                      {t(/* i18n-dynamic */ o.labelKey)}
                                    </option>
                                  ))}
                                </select>
                              </div>

                              {action.type === "run_script" && (
                                <InlineEntityPicker
                                  value={action.scriptId ?? ""}
                                  onChange={(id) =>
                                    updateAction(index, ai, { scriptId: id })
                                  }
                                  endpoint="/scripts?limit=200"
                                  label={i18n.t(
                                    "policies:configurationPolicies.featureTabs.automationTab.script",
                                  )}
                                  placeholder={i18n.t(
                                    "policies:configurationPolicies.featureTabs.automationTab.selectAScript",
                                  )}
                                  compact
                                  transform={(items) =>
                                    items.map((s: any) => ({
                                      id: s.id,
                                      name:
                                        s.name ||
                                        i18n.t(
                                          "policies:configurationPolicies.featureTabs.automationTab.unnamedScript",
                                        ),
                                      extra: s.language
                                        ? `${s.language} — ${s.category || i18n.t("policies:configurationPolicies.featureTabs.automationTab.general")}`
                                        : s.category,
                                    }))
                                  }
                                />
                              )}

                              {action.type === "execute_command" && (
                                <div>
                                  <label className="text-xs font-medium text-muted-foreground">
                                    {i18n.t(
                                      "policies:configurationPolicies.featureTabs.automationTab.command",
                                    )}
                                  </label>
                                  <input
                                    value={action.command ?? ""}
                                    onChange={(e) =>
                                      updateAction(index, ai, {
                                        command: e.target.value,
                                      })
                                    }
                                    placeholder={i18n.t(
                                      "policies:configurationPolicies.featureTabs.automationTab.eGSystemctlRestartNginx",
                                    )}
                                    className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm font-mono"
                                  />
                                </div>
                              )}

                              {action.type === "create_alert" && (
                                <div className="grid gap-2 sm:grid-cols-2">
                                  <div>
                                    <label className="text-xs font-medium text-muted-foreground">
                                      {i18n.t(
                                        "policies:configurationPolicies.featureTabs.automationTab.severity",
                                      )}
                                    </label>
                                    <select
                                      value={action.alertSeverity ?? "medium"}
                                      onChange={(e) =>
                                        updateAction(index, ai, {
                                          alertSeverity: e.target.value,
                                        })
                                      }
                                      className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                    >
                                      <option value="critical">
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.automationTab.critical",
                                        )}
                                      </option>
                                      <option value="high">
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.automationTab.high",
                                        )}
                                      </option>
                                      <option value="medium">
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.automationTab.medium",
                                        )}
                                      </option>
                                      <option value="low">
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.automationTab.low",
                                        )}
                                      </option>
                                      <option value="info">
                                        {i18n.t(
                                          "policies:configurationPolicies.featureTabs.automationTab.info",
                                        )}
                                      </option>
                                    </select>
                                  </div>
                                  <div>
                                    <label className="text-xs font-medium text-muted-foreground">
                                      {i18n.t(
                                        "policies:configurationPolicies.featureTabs.automationTab.message",
                                      )}
                                    </label>
                                    <input
                                      value={action.alertMessage ?? ""}
                                      onChange={(e) =>
                                        updateAction(index, ai, {
                                          alertMessage: e.target.value,
                                        })
                                      }
                                      placeholder={i18n.t(
                                        "policies:configurationPolicies.featureTabs.automationTab.alertMessage",
                                      )}
                                      className="mt-1 h-8 w-full rounded-md border bg-background px-2 text-sm"
                                    />
                                  </div>
                                </div>
                              )}

                              {action.type === "send_notification" && (
                                <InlineEntityPicker
                                  value={action.notificationChannelId ?? ""}
                                  onChange={(id) =>
                                    updateAction(index, ai, {
                                      notificationChannelId: id,
                                    })
                                  }
                                  endpoint="/alerts/channels?limit=200"
                                  label={i18n.t(
                                    "policies:configurationPolicies.featureTabs.automationTab.notificationChannel",
                                  )}
                                  placeholder={i18n.t(
                                    "policies:configurationPolicies.featureTabs.automationTab.selectAChannel",
                                  )}
                                  compact
                                  transform={(items) =>
                                    items.map((ch: any) => ({
                                      id: ch.id,
                                      name:
                                        ch.name ||
                                        i18n.t(
                                          "policies:configurationPolicies.featureTabs.automationTab.unnamedChannel",
                                        ),
                                      extra: ch.type,
                                    }))
                                  }
                                />
                              )}

                              {action.type === "deploy_software" && (
                                <div className="space-y-1.5">
                                  <InlineEntityPicker
                                    value={action.catalogId ?? ""}
                                    onChange={(id) =>
                                      updateAction(index, ai, { catalogId: id })
                                    }
                                    endpoint="/software/catalog?limit=100"
                                    label={i18n.t(
                                      "policies:configurationPolicies.featureTabs.automationTab.software",
                                    )}
                                    placeholder={i18n.t(
                                      "policies:configurationPolicies.featureTabs.automationTab.selectSoftware",
                                    )}
                                    compact
                                    transform={(items) =>
                                      items.map((s: any) => ({
                                        id: s.id,
                                        name:
                                          s.name ||
                                          i18n.t(
                                            "policies:configurationPolicies.featureTabs.automationTab.unnamedSoftware",
                                          ),
                                        extra: s.vendor || s.category,
                                      }))
                                    }
                                  />
                                  <p className="text-xs text-muted-foreground">
                                    {i18n.t(
                                      "policies:configurationPolicies.featureTabs.automationTab.installsTheLatestVersionOfTheSelected",
                                    )}
                                  </p>
                                </div>
                              )}
                              {showValidation && isActionIncomplete(action) && (
                                <p role="alert" className="text-xs text-destructive">
                                  {t("configurationPolicies.featureTabs.automationTab.actionFieldRequired", {
                                    field: t(/* i18n-dynamic */ requiredActionField[action.type].labelKey),
                                  })}
                                </p>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() => removeAction(index, ai)}
                              disabled={item.actions.length <= 1}
                              className="mt-4 flex h-8 w-8 items-center justify-center rounded-md text-destructive hover:bg-muted disabled:opacity-50"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                      {showValidation && item.actions.length === 0 && (
                        <p role="alert" className="text-xs text-destructive">
                          {t("configurationPolicies.featureTabs.automationTab.actionsRequired")}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* On Failure */}
                  <div>
                    <label className="text-xs font-medium text-muted-foreground">
                      {i18n.t(
                        "policies:configurationPolicies.featureTabs.automationTab.onFailure",
                      )}
                    </label>
                    <div className="mt-1.5 grid gap-2 sm:grid-cols-3">
                      {onFailureOptions.map((opt) => (
                        <label
                          key={opt.value}
                          className={`flex cursor-pointer flex-col gap-1 rounded-md border p-3 text-sm transition ${
                            item.onFailure === opt.value
                              ? "border-primary/40 bg-primary/10 text-primary"
                              : "border-muted text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <input
                            type="radio"
                            name={`onFailure-${index}`}
                            value={opt.value}
                            checked={item.onFailure === opt.value}
                            onChange={() =>
                              updateItem(index, { onFailure: opt.value })
                            }
                            className="hidden"
                          />
                          <span className="font-medium text-foreground">
                            {t(/* i18n-dynamic */ opt.labelKey)}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {t(/* i18n-dynamic */ opt.descriptionKey)}
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </FeatureTabShell>
    {/* Outside the shell, so filtering the history never marks the tab changed. */}
    {historySource && (
      <AutomationRunHistory
        source={historySource}
        isOpen
        onClose={() => setHistorySource(null)}
      />
    )}
    </>
  );
}
