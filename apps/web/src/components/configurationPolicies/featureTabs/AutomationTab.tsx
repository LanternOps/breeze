import { Fragment, useState, useEffect, useRef, useMemo } from "react";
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
import { EntityReads } from "./entityReads";
import HashLink from "@/components/shared/HashLink";
import AutomationRunHistory, {
  type RunHistorySource,
  type RunHistoryTrigger,
} from "@/components/automations/AutomationRunHistory";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { useDefaultTimezone } from "@/hooks/useDefaultTimezone";
import { QUIET_PERIOD_MINUTES, type JobTrigger } from "@breeze/shared";
import AutomationTriggerList, {
  DEFAULT_SCHEDULE_CRON,
  STORED_TIMEZONE_FALLBACK,
  hasBlockingTriggerIssue,
  type TriggerDraft,
} from "./AutomationTriggerList";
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
  /** Existing triggers keep their server-minted `id`; new ones carry none. */
  triggers: (JobTrigger | TriggerDraft)[];
  quietPeriodMinutes: number;
  actions: Action[];
  onFailure: OnFailure;
  /** Set only for a stored legacy type this tab does not know; kept as stored. */
  triggerType?: string;
};
// A stored item may still carry the single-trigger fields; they are read once
// to derive `triggers` and never written back (the API answers 400
// TRIGGER_CONFLICT when both spellings are sent and disagree).
type StoredAutomationItem = Partial<AutomationItem> & {
  triggerType?: TriggerType | (string & {});
  cronExpression?: string;
  timezone?: string;
  eventType?: string;
};
const defaultItem: AutomationItem = {
  name: "",
  enabled: true,
  triggers: [],
  quietPeriodMinutes: QUIET_PERIOD_MINUTES.default,
  actions: [{ type: "run_script" }],
  onFailure: "stop",
};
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
// What the server does (executeAutomationActionsInOrder): a step "fails" when it
// cannot be started on a device. "notify" skips the rest there, as "stop" does,
// and writes to the channels of the automation's own notification steps.
const onFailureOptions: {
  value: OnFailure;
  labelKey: string;
  descriptionKey: string;
}[] = [
  {
    value: "stop",
    labelKey: "configurationPolicies.featureTabs.automationTab.stop",
    descriptionKey: "configurationPolicies.featureTabs.automationTab.stopHelp",
  },
  {
    value: "continue",
    labelKey: "configurationPolicies.featureTabs.automationTab.continue",
    descriptionKey: "configurationPolicies.featureTabs.automationTab.continueHelp",
  },
  {
    value: "notify",
    labelKey: "configurationPolicies.featureTabs.automationTab.stopAndNotify",
    descriptionKey: "configurationPolicies.featureTabs.automationTab.stopAndNotifyHelp",
  },
];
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
/** The stored choice under any spelling the API accepts, the form's own first. */
function storedChoice(action: Action): string {
  const record = action as Record<string, unknown>;
  const value = [
    requiredActionField[action.type].key as string,
    ...(actionFieldAliases[action.type] ?? []),
  ]
    .map((key) => record[key])
    .find((v) => typeof v === "string" && v.trim() !== "");
  return (value as string | undefined) ?? "";
}
/** A new choice under the form's own spelling; an older one must not outlive it. */
function choicePatch(action: Action, id: string): Partial<Action> {
  return {
    ...Object.fromEntries(
      (actionFieldAliases[action.type] ?? []).map((key) => [key, undefined]),
    ),
    [requiredActionField[action.type].key]: id,
  };
}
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
const KNOWN_LEGACY_TYPES: readonly string[] = ["schedule", "event", "manual"];
// An item with no triggers (the API sends an empty list beside the legacy
// fields) whose stored `triggerType` is none of the types this tab knows.
function hasUnknownLegacyType(stored: StoredAutomationItem): boolean {
  return (
    (!Array.isArray(stored.triggers) || stored.triggers.length === 0) &&
    typeof stored.triggerType === "string" &&
    stored.triggerType !== "" &&
    !KNOWN_LEGACY_TYPES.includes(stored.triggerType)
  );
}
function deriveTriggers(stored: StoredAutomationItem): TriggerDraft[] {
  if (Array.isArray(stored.triggers)) return stored.triggers as TriggerDraft[];
  if (stored.triggerType === "schedule")
    return [
      {
        kind: "schedule",
        cron: stored.cronExpression ?? "",
        timezone: stored.timezone || STORED_TIMEZONE_FALLBACK,
      },
    ];
  if (stored.triggerType === "event")
    return [{ kind: "event", eventType: stored.eventType ?? "" }];
  return []; // manual
}
function normalizeItem(stored: StoredAutomationItem): AutomationItem {
  const {
    triggerType: _triggerType,
    cronExpression: _cronExpression,
    timezone: _timezone,
    eventType: _eventType,
    ...rest
  } = stored;
  // A legacy type this version does not know is not a manual item: its stored
  // fields travel with the item so a save does not rewrite it.
  const unknownLegacy = hasUnknownLegacyType(stored)
    ? {
        triggerType: stored.triggerType,
        cronExpression: stored.cronExpression,
        timezone: stored.timezone,
        eventType: stored.eventType,
      }
    : {};
  return {
    ...(rest as AutomationItem),
    ...unknownLegacy,
    actions: Array.isArray(stored.actions)
      ? stored.actions
      : [...defaultItem.actions],
    triggers: deriveTriggers(stored),
    quietPeriodMinutes:
      typeof stored.quietPeriodMinutes === "number"
        ? stored.quietPeriodMinutes
        : QUIET_PERIOD_MINUTES.default,
  };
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
    return ((raw as any).items as StoredAutomationItem[]).map(normalizeItem);
  }
  // Legacy single-item format
  if ((raw as any).triggerType) {
    return [normalizeItem({ ...(raw as StoredAutomationItem), name: automationNumber(1) })];
  }
  return [];
}
/** The name that a new automation starts with, in the language it was made in. */
function automationNumber(number: number): string {
  return i18n.t("policies:configurationPolicies.featureTabs.automationTab.newAutomationName", { number });
}
function triggerSummary(trigger: AutomationItem["triggers"][number]): string {
  if (trigger.kind === "schedule") {
    const tz =
      trigger.timezone && trigger.timezone !== "UTC"
        ? ` (${trigger.timezone})`
        : "";
    return (trigger.cron || i18n.t("policies:configurationPolicies.featureTabs.automationTab.noSchedule")) + tz;
  }
  if (trigger.kind === "event") return trigger.eventType || i18n.t("policies:configurationPolicies.featureTabs.automationTab.noEvent");
  return i18n.t("policies:configurationPolicies.featureTabs.automationTab.webhook");
}
// The saved triggers of an item, as the run history labels its runs. A trigger
// not yet saved has no id and no runs.
function historyTriggers(item: AutomationItem | undefined): RunHistoryTrigger[] {
  return (item?.triggers ?? []).flatMap<RunHistoryTrigger>((trigger) => {
    if (!("id" in trigger) || !trigger.id || trigger.kind === "webhook") return [];
    return trigger.kind === "schedule"
      ? [{ id: trigger.id, kind: trigger.kind, cron: trigger.cron, timezone: trigger.timezone }]
      : [{ id: trigger.id, kind: trigger.kind, eventType: trigger.eventType }];
  });
}
// The API's refusal code for a save that adds or changes a device-acting
// automation without devices:execute (automationExecuteGate.ts).
const EXECUTE_REQUIRED = "AUTOMATION_EXECUTE_REQUIRED";
export default function AutomationTab({
  policyId,
  existingLink,
  onLinkChanged,
  parentLink,
  orgId,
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
  // The items as last saved: run history labels come from these, so an edit
  // that is not saved yet cannot relabel runs that already happened.
  const savedItems = useMemo(() => loadItems(effectiveLink), [effectiveLink]);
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
  const defaultTimezone = useDefaultTimezone(!isInherited);
  const addItem = () => {
    const newItem: AutomationItem = {
      ...defaultItem,
      name: automationNumber(items.length + 1),
      actions: [{ ...defaultItem.actions[0] }],
      triggers: [{ kind: "schedule", cron: DEFAULT_SCHEDULE_CRON, timezone: defaultTimezone }],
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
      (item) =>
        item.actions.length === 0 ||
        item.actions.some(isActionIncomplete) ||
        hasBlockingTriggerIssue(
          "config_policy",
          item.triggers as TriggerDraft[],
          item.quietPeriodMinutes,
        ),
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
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
    if (ok) onLinkChanged(null, "automation");
  };
  const handleRevert = async () => {
    if (!existingLink) return;
    setLastWrite("remove");
    const ok = await remove(existingLink.id, { toParent: !!parentLink });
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
    <EntityReads>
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
          className="mb-4 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive-ink"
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
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.automationTab.automations",
            )}
          </h3>
          {items.length > 0 && (
            <span className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-full bg-primary/10 px-1.5 text-xs font-medium text-primary-ink">
              {items.length}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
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
          className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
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
            className="mt-3 inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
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
          const badgeKind = item.triggers[0]?.kind ?? "manual";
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
              <div className="flex w-full flex-wrap items-center justify-end pr-4">
                {/* The padding lives on the BUTTON, not the wrapper. Putting it
                    on the inert wrapper shrinks the disclosure hit target to
                    the text height and leaves the surrounding padding dead —
                    the old markup had a full-row target and this must keep it.
                    `self-stretch` gives it the full header height. */}
                <button
                  type="button"
                  onClick={() => setExpandedIndex(isExpanded ? null : index)}
                  aria-expanded={isExpanded}
                  // Too narrow for the name beside them, the row gives the run history and the bin a line of their own.
                  className="flex min-w-0 flex-1 basis-60 flex-wrap items-center gap-x-3 gap-y-1 self-stretch py-3 pl-4 text-left"
                >
                  {isExpanded ? (
                    <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 max-w-[calc(100%-1.75rem)] break-words text-sm font-medium">
                    {item.name ||
                      i18n.t(
                        "policies:configurationPolicies.featureTabs.automationTab.untitledAutomation",
                      )}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium">
                    {badgeKind === "schedule" ? (
                      <Clock className="h-3.5 w-3.5" />
                    ) : badgeKind === "event" ? (
                      <Radio className="h-3.5 w-3.5" />
                    ) : (
                      <Hand className="h-3.5 w-3.5" />
                    )}
                    {t(
                      /* i18n-dynamic */ `configurationPolicies.featureTabs.automationTab.${
                        badgeKind === "webhook" ? "webhook" : badgeKind
                      }`,
                    )}
                  </span>
                  <span className="max-w-full break-words text-xs text-muted-foreground">
                    {item.triggers.map((trigger, at) => (
                      // A schedule reads only in one piece: "0 3 * * *".
                      <Fragment key={at}>{at > 0 && " "}<span className="inline-block max-w-full">{triggerSummary(trigger)}{at < item.triggers.length - 1 && ","}</span></Fragment>
                    ))}
                  </span>
                  {!item.enabled && (
                    <span className="rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning-ink">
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
                      triggers: historyTriggers(savedItems.find((saved) => saved.itemKey === item.itemKey)),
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
                  className="ml-2 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-destructive-ink hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50"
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

                  {item.triggerType && (
                    <p
                      data-testid={`automation-${index}-unknown-trigger`}
                      className="mt-3 flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 p-2 text-xs text-warning-ink"
                    >
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>
                        {t(
                          "configurationPolicies.featureTabs.automationTab.unknownTriggerType",
                          { type: item.triggerType },
                        )}
                      </span>
                    </p>
                  )}

                  <AutomationTriggerList
                    host="config_policy"
                    idPrefix={`automation-${index}`}
                    triggers={item.triggers}
                    quietPeriodMinutes={item.quietPeriodMinutes}
                    onChange={(triggers, quietPeriodMinutes) =>
                      updateItem(index, { triggers, quietPeriodMinutes })
                    }
                  />

                  {/* Actions */}
                  <div>
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-medium text-muted-foreground">
                        {i18n.t("common:labels.actions")}
                      </label>
                      <button
                        type="button"
                        onClick={() => addAction(index)}
                        className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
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
                                  className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm"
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
                                  value={storedChoice(action)}
                                  onChange={(id) =>
                                    updateAction(index, ai, choicePatch(action, id))
                                  }
                                  // What a policy may run: the scripts of its own organization, those for all
                                  // organizations and the built-in ones. No address leaves out every
                                  // organization, as a policy of the MSP needs it: `usable` does.
                                  endpoint={`/scripts?limit=200&includeContent=false&includeSystem=true${orgId ? `&orgId=${encodeURIComponent(orgId)}` : ""}`}
                                  usable={orgId === null ? (script) => script.isSystem || script.orgId == null : undefined}
                                  itemEndpoint="/scripts"
                                  recordKind="script"
                                  serverSearch
                                  serverSearchMatchesCase
                                  label={i18n.t(
                                    "policies:configurationPolicies.featureTabs.automationTab.script",
                                  )}
                                  placeholder={i18n.t(
                                    "policies:configurationPolicies.featureTabs.automationTab.selectAScript",
                                  )}
                                  compact
                                  transform={(items) =>
                                    items.map((s: { id: string; name?: string; language?: string; category?: string; description?: string | null }) => ({
                                      id: s.id,
                                      name:
                                        s.name ||
                                        i18n.t(
                                          "policies:configurationPolicies.featureTabs.automationTab.unnamedScript",
                                        ),
                                      extra: s.language
                                        ? `${s.language} — ${s.category || i18n.t("policies:configurationPolicies.featureTabs.automationTab.general")}`
                                        : s.category,
                                      words: s.description ?? undefined,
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
                                  value={storedChoice(action)}
                                  onChange={(id) =>
                                    updateAction(index, ai, choicePatch(action, id))
                                  }
                                  endpoint="/alerts/channels?limit=200"
                                  itemEndpoint="/alerts/channels"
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
                                    value={storedChoice(action)}
                                    onChange={(id) =>
                                      updateAction(index, ai, choicePatch(action, id))
                                    }
                                    endpoint="/software/catalog?limit=100"
                                    itemEndpoint="/software/catalog"
                                    serverSearch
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
                                <p role="alert" className="text-xs text-destructive-ink">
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
                              className="mt-4 flex h-8 w-8 items-center justify-center rounded-md text-destructive-ink hover:bg-muted disabled:opacity-50"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                      {showValidation && item.actions.length === 0 && (
                        <p role="alert" className="text-xs text-destructive-ink">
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
                    <p
                      data-testid="automation-failed-step-meaning"
                      className="mt-1 text-xs text-muted-foreground"
                    >
                      {t("configurationPolicies.featureTabs.automationTab.failedStepMeaning")}
                    </p>
                    <div className="mt-1.5 grid gap-2 sm:grid-cols-3">
                      {onFailureOptions.map((opt) => (
                        <label
                          key={opt.value}
                          className={`relative has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring flex cursor-pointer flex-col gap-1 rounded-md border p-3 text-sm transition ${
                            item.onFailure === opt.value
                              ? "border-primary/40 bg-primary/10 text-primary-ink"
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
                            className="sr-only"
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
    </EntityReads>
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
