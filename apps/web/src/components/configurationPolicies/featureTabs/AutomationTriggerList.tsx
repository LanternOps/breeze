import { useMemo, useState } from "react";
import { Plus, Trash2, Clock, Radio, Webhook } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { z } from "zod";
import {
  POLICY_AUTOMATION_EVENT_TYPES,
  MAX_TRIGGERS,
  MAX_SCHEDULE_TRIGGERS,
  QUIET_PERIOD_MINUTES,
  flowDocumentV2InputSchema,
  jobTriggerInputListSchema,
  quietPeriodMinutesSchema,
  isJobTriggerLimitIssue,
  type FlowFormTrigger,
  type FlowIssue,
  type JobTriggerInput,
  type PolicyAutomationEventType,
} from "@breeze/shared";
import { EventRateLimitNote } from "@/components/automations/runTriggers";
import { getEventTypeOptions } from "@/components/automations/eventTypeOptions";
import TimezoneSelect from "@/components/shared/TimezoneSelect";
import { ConfirmDialog } from "@/components/shared/ConfirmDialog";
import { formatNumber } from "@/lib/i18n/format";
import { useDefaultTimezone } from "@/hooks/useDefaultTimezone";
import { FlowEventFields, FlowWebhookFields } from "./flowTriggerFields";
import { shortestRunDistance } from "./quietPeriodSchedule";

/**
 * The trigger list of one job (#13824). Controlled: every edit goes out through
 * `onChange` into the owner's item state and is written by the owner's single
 * Save (settings rule 7: no per-list save). An empty list means manual.
 * Hosts:
 *  - `config_policy`: a configuration policy automation item (shared job trigger shape);
 *  - `flow`: the flow editor (B2b), through `FlowTriggerList`. A flow trigger is the
 *    stored v2 flow trigger (`FlowFormTrigger`): an event filter, one webhook with its
 *    auth mode, organization resolver (partner-wide) and device path, the wider flow
 *    event catalogue, and its own wording (`flows:flowEditor.form.triggers.*`). It is
 *    validated by the stored flow schema, not by `jobTriggerInputListSchema('flow')`.
 */
export type TriggerDraft = JobTriggerInput | FlowFormTrigger;
export type TriggerListHost = "config_policy" | "flow";

const NS = "configurationPolicies.featureTabs.automationTab";
const FLOW_NS = "flowEditor.form.triggers";

/** The stored flow trigger list schema (count, per-kind caps, item shapes), as the API judges a v2 document. */
const flowTriggerListSchema = flowDocumentV2InputSchema.shape.triggers;

export const DEFAULT_SCHEDULE_CRON = "0 */6 * * *";
/** The zone of a stored schedule that names none; a new one takes `useDefaultTimezone`. */
export const STORED_TIMEZONE_FALLBACK = "UTC";

export const cronPresets = [
  { key: "every5Min", labelKey: `${NS}.every5Min`, value: "*/5 * * * *" },
  { key: "everyHour", labelKey: `${NS}.everyHour`, value: "0 * * * *" },
  { key: "every6Hours", labelKey: `${NS}.every6Hours`, value: "0 */6 * * *" },
  { key: "dailyAtMidnight", labelKey: `${NS}.dailyAtMidnight`, value: "0 0 * * *" },
  { key: "weekdaysAt9am", labelKey: `${NS}.weekdaysAt9am`, value: "0 9 * * 1-5" },
  { key: "weeklySunday", labelKey: `${NS}.weeklySunday`, value: "0 0 * * 0" },
];

// Offered event types come from the shared published-only list (#12710); the
// Record type makes a new entry there fail to compile until it has a label.
const eventTypeLabelKeys: Record<PolicyAutomationEventType, string> = {
  "device.offline": `${NS}.deviceOffline`,
  "device.online": `${NS}.deviceOnline`,
  "device.enrolled": `${NS}.deviceEnrolled`,
  "alert.triggered": `${NS}.alertTriggered`,
  "alert.resolved": `${NS}.alertResolved`,
};
export const eventTypes = POLICY_AUTOMATION_EVENT_TYPES.map((value) => ({
  value: value as string,
  labelKey: eventTypeLabelKeys[value],
}));

type IssueCode =
  | "limit"
  | "scheduleLimit"
  | "webhookLimit"
  | "filter"
  | "resolver"
  | "devicePath"
  | "cron"
  | "timezone"
  | "eventRequired"
  | "eventDuplicate"
  | "eventUnsupported"
  | "invalid";

export type TriggerIssue = {
  /** Index of the offending trigger, or null for a whole-list problem. */
  index: number | null;
  code: IssueCode;
  /** A warning is shown but does not stop a save (a stored type the list no longer offers). */
  blocking: boolean;
};

/** Validate against the shared schema and classify each issue; no raw zod text leaves this module. */
export function validateTriggers(
  host: TriggerListHost,
  triggers: TriggerDraft[],
  quietPeriodMinutes: number,
): { triggerIssues: TriggerIssue[]; quietInvalid: boolean } {
  const triggerIssues: TriggerIssue[] = [];
  const parsed: z.ZodSafeParseResult<unknown> =
    host === "flow" ? flowTriggerListSchema.safeParse(triggers) : jobTriggerInputListSchema(host).safeParse(triggers);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const index = typeof issue.path[0] === "number" ? issue.path[0] : null;
      const field = issue.path[1];
      let code: IssueCode = "invalid";
      let blocking = true;
      if (isJobTriggerLimitIssue(issue)) {
        const tooManySchedules = issue.message.includes("schedule");
        const tooManyWebhooks = issue.message.includes("webhook");
        code = tooManySchedules ? "scheduleLimit" : tooManyWebhooks ? "webhookLimit" : "limit";
      } else if (index === null) code = "limit";
      else if (field === "filter") code = "filter";
      else if (field === "orgResolver") code = "resolver";
      else if (field === "devicePath") code = "devicePath";
      else if (field === "cron") code = "cron";
      else if (field === "timezone") code = "timezone";
      else if (field === "eventType") {
        if (issue.code === "too_small") code = "eventRequired";
        else if (issue.message.startsWith("only one trigger")) code = "eventDuplicate";
        else {
          // The API refuses an event type outside the catalogue (TRIGGER_INVALID), so hold the save.
          code = "eventUnsupported";
        }
      }
      triggerIssues.push({ index, code, blocking });
    }
  }
  return {
    triggerIssues,
    quietInvalid: !quietPeriodMinutesSchema.safeParse(quietPeriodMinutes).success,
  };
}

/** True when a save should be held back for the list or its quiet period. */
export function hasBlockingTriggerIssue(
  host: TriggerListHost,
  triggers: TriggerDraft[],
  quietPeriodMinutes: number,
): boolean {
  const { triggerIssues, quietInvalid } = validateTriggers(host, triggers, quietPeriodMinutes);
  return quietInvalid || triggerIssues.some((i) => i.blocking);
}

const inputClass =
  "mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60";
const addButtonClass =
  "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50";

export interface AutomationTriggerListProps {
  host: TriggerListHost;
  triggers: TriggerDraft[];
  quietPeriodMinutes: number;
  onChange: (triggers: TriggerDraft[], quietPeriodMinutes: number) => void;
  disabled?: boolean;
  /** Prefix for ids and data-testid values; unique per list on a page. */
  idPrefix: string;
  /** Host `flow`: the flow is partner-wide, so a webhook names how it finds the organization. */
  partnerWide?: boolean;
  /** Host `flow`: live validation issues (a non-durable event delivery warning is shown by the events). */
  issues?: FlowIssue[];
}

type FlowEventDraft = Extract<FlowFormTrigger, { kind: "event" }>;
type FlowWebhookDraft = Extract<FlowFormTrigger, { kind: "webhook" }>;

export default function AutomationTriggerList({
  host,
  triggers,
  quietPeriodMinutes,
  onChange,
  disabled = false,
  idPrefix,
  partnerWide = false,
  issues: flowIssues = [],
}: AutomationTriggerListProps) {
  const { t: tPolicies } = useTranslation("policies");
  const { t: tFlows } = useTranslation("flows");
  const { t: tScripts } = useTranslation("scripts");
  const isFlow = host === "flow";
  const defaultTimezone = useDefaultTimezone(!disabled);
  /** The host's own wording: a flow says "flow", a policy item says "automation". */
  const copy = (key: string, options?: Record<string, unknown>): string =>
    isFlow
      ? tFlows(/* i18n-dynamic */ `${FLOW_NS}.${key}`, options)
      : tPolicies(/* i18n-dynamic */ `${NS}.${key}`, options);
  const [confirmRemoveIndex, setConfirmRemoveIndex] = useState<number | null>(null);

  // The flow catalogue is the engine's wider event list; a policy item keeps the published-only one.
  const flowEventOptions = useMemo(() => getEventTypeOptions(tScripts), [tScripts]);
  const eventOptions: Array<{ value: string; label: string }> = isFlow
    ? flowEventOptions
    : eventTypes.map((e) => ({ value: e.value, label: tPolicies(/* i18n-dynamic */ e.labelKey) }));
  const eventWarnings = isFlow ? flowIssues.filter((i) => i.code === "event_dispatch_not_durable") : [];

  const { triggerIssues, quietInvalid } = useMemo(
    () => validateTriggers(host, triggers, quietPeriodMinutes),
    [host, triggers, quietPeriodMinutes],
  );

  const runDistance = useMemo(() => shortestRunDistance(triggers), [triggers]);
  const quietSkipsRuns = !quietInvalid && runDistance !== null && runDistance < quietPeriodMinutes;

  const scheduleCount = triggers.filter((tr) => tr.kind === "schedule").length;
  const usedEvents = new Set(
    triggers.flatMap((tr) => (tr.kind === "event" ? [tr.eventType] : [])),
  );
  const nextFreeEvent = eventOptions.find((e) => !usedEvents.has(e.value));
  const allEvents = triggers.length > 0 && triggers.every((trigger) => trigger.kind === "event");
  const atCap = triggers.length >= MAX_TRIGGERS;
  const hasWebhook = triggers.some((tr) => tr.kind === "webhook");

  const emit = (next: TriggerDraft[], quiet = quietPeriodMinutes) => onChange(next, quiet);
  const patch = (index: number, change: Partial<TriggerDraft>) =>
    emit(triggers.map((tr, i) => (i === index ? ({ ...tr, ...change } as TriggerDraft) : tr)));
  /** Replace one trigger whole: a flow field that is cleared leaves the trigger, it is not kept as empty. */
  const replaceAt = (index: number, next: TriggerDraft) => emit(triggers.map((tr, i) => (i === index ? next : tr)));
  const removeAt = (index: number) => {
    emit(triggers.filter((_, i) => i !== index));
    setConfirmRemoveIndex(null);
  };
  // Leaving the item with no automatic trigger turns it manual: ask first.
  const requestRemove = (index: number) => {
    if (triggers.length === 1) setConfirmRemoveIndex(index);
    else removeAt(index);
  };

  const issueText = (code: IssueCode): string => {
    switch (code) {
      case "limit":
        return copy("errTriggerLimit", { max: MAX_TRIGGERS });
      case "scheduleLimit":
        return copy("errScheduleLimit", { max: MAX_SCHEDULE_TRIGGERS });
      // Flow fields: a configuration policy item never has them (its schema refuses webhooks and filters).
      case "webhookLimit":
        return isFlow ? copy("errWebhookLimit") : copy("errTriggerInvalid");
      case "filter":
        return isFlow ? copy("errFilter") : copy("errTriggerInvalid");
      case "resolver":
        return isFlow ? copy("errResolver") : copy("errTriggerInvalid");
      case "devicePath":
        return isFlow ? copy("errDevicePath") : copy("errTriggerInvalid");
      case "cron":
        return copy("errCron");
      case "timezone":
        return copy("errTimezone");
      case "eventRequired":
        return copy("errEventRequired");
      case "eventDuplicate":
        return copy("errEventDuplicate");
      case "eventUnsupported":
        return copy("errEventUnsupported");
      default:
        return copy("errTriggerInvalid");
    }
  };

  const isListCode = (code: IssueCode) => code === "limit" || code === "scheduleLimit" || code === "webhookLimit";
  const listIssues = triggerIssues.filter((i) => i.index === null || isListCode(i.code));
  const rowIssues = (index: number) => triggerIssues.filter((i) => i.index === index && !isListCode(i.code));

  return (
    <div data-testid={`${idPrefix}-triggers`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="text-xs font-medium text-muted-foreground">
          {copy("triggers")}
        </label>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            data-testid={`${idPrefix}-add-schedule`}
            disabled={disabled || atCap || scheduleCount >= MAX_SCHEDULE_TRIGGERS}
            onClick={() =>
              emit([
                ...triggers,
                { kind: "schedule", cron: DEFAULT_SCHEDULE_CRON, timezone: defaultTimezone },
              ])
            }
            className={addButtonClass}
          >
            <Plus className="h-3 w-3" />
            {copy("addSchedule")}
          </button>
          <button
            type="button"
            data-testid={`${idPrefix}-add-event`}
            disabled={disabled || atCap || !nextFreeEvent}
            onClick={() =>
              nextFreeEvent &&
              emit([
                ...triggers,
                // A flow event trigger carries its filter (empty: every event of the type).
                isFlow
                  ? { kind: "event", eventType: nextFreeEvent.value, filter: {} }
                  : { kind: "event", eventType: nextFreeEvent.value },
              ])
            }
            className={addButtonClass}
          >
            <Plus className="h-3 w-3" />
            {copy("addEvent")}
          </button>
          {host === "flow" && (
            <button
              type="button"
              data-testid={`${idPrefix}-add-webhook`}
              disabled={disabled || atCap || hasWebhook}
              onClick={() => emit([...triggers, { kind: "webhook", auth: "hmac" }])}
              className={addButtonClass}
            >
              <Plus className="h-3 w-3" />
              {copy("addWebhook")}
            </button>
          )}
        </div>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{copy("triggersHelp")}</p>

      {triggers.length === 0 && (
        <p
          data-testid={`${idPrefix}-empty`}
          className="mt-2 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground"
        >
          {copy("noTriggers")}
        </p>
      )}

      {/* The limit is for items with a quiet period. */}
      {allEvents && !isFlow && quietPeriodMinutes > 0 && <EventRateLimitNote className="mt-2" />}
      {allEvents && isFlow && (
        <p data-testid={`${idPrefix}-flow-rate-limit-note`} className="mt-2 text-xs text-muted-foreground">
          {copy("rateLimitNote")}
        </p>
      )}
      {triggers.some((trigger) => trigger.kind === "event") &&
        eventWarnings.map((w, i) => (
          <p
            key={`${w.code}-${i}`}
            role="status"
            className="mt-2 rounded border border-warning/40 bg-warning/10 p-2 text-sm"
            data-testid="flow-editor-event-unavailable"
          >
            {tFlows("enable.eventNotDurable")}
          </p>
        ))}

      <div className="mt-2 space-y-2">
        {triggers.map((trigger, index) => {
          const issues = rowIssues(index);
          return (
            <div
              key={index}
              data-testid={`${idPrefix}-trigger-${index}`}
              className="rounded-md border bg-background p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-sm font-medium">
                  {trigger.kind === "schedule" && <Clock className="h-3.5 w-3.5" />}
                  {trigger.kind === "event" && <Radio className="h-3.5 w-3.5" />}
                  {trigger.kind === "webhook" && <Webhook className="h-3.5 w-3.5" />}
                  {copy(trigger.kind)}
                </span>
                <button
                  type="button"
                  data-testid={`${idPrefix}-trigger-${index}-remove`}
                  disabled={disabled}
                  onClick={() => requestRemove(index)}
                  aria-label={copy("removeTrigger", { number: index + 1 })}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-destructive-ink hover:bg-destructive/10 disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>

              {trigger.kind === "schedule" && (
                <div className="mt-2 space-y-3">
                  <div>
                    <label
                      htmlFor={`${idPrefix}-trigger-${index}-cron`}
                      className="text-xs font-medium text-muted-foreground"
                    >
                      {copy("cronExpression")}
                    </label>
                    <input
                      id={`${idPrefix}-trigger-${index}-cron`}
                      data-testid={`${idPrefix}-trigger-${index}-cron`}
                      value={trigger.cron}
                      disabled={disabled}
                      onChange={(e) => patch(index, { cron: e.target.value })}
                      placeholder="0 */6 * * *"
                      className={`${inputClass} font-mono`}
                    />
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {cronPresets.map((preset) => (
                        <button
                          key={preset.value}
                          type="button"
                          disabled={disabled}
                          onClick={() => patch(index, { cron: preset.value })}
                          className={`rounded-md border px-2 py-1 text-xs transition disabled:opacity-50 ${
                            trigger.cron === preset.value
                              ? "border-primary bg-primary/10 text-foreground"
                              : "text-muted-foreground hover:bg-muted"
                          }`}
                        >
                          {isFlow ? copy(preset.key) : tPolicies(/* i18n-dynamic */ preset.labelKey)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label
                      htmlFor={`${idPrefix}-trigger-${index}-timezone`}
                      className="text-xs font-medium text-muted-foreground"
                    >
                      {copy("timezone")}
                    </label>
                    <div className="mt-1">
                      <TimezoneSelect
                        id={`${idPrefix}-trigger-${index}-timezone`}
                        label={copy("timezone")}
                        value={trigger.timezone || STORED_TIMEZONE_FALLBACK}
                        onChange={(timezone) => patch(index, { timezone })}
                        testId={`${idPrefix}-trigger-${index}-timezone`}
                      />
                    </div>
                  </div>
                </div>
              )}

              {trigger.kind === "event" && (
                <div className="mt-2">
                  <label
                    htmlFor={`${idPrefix}-trigger-${index}-event`}
                    className="text-xs font-medium text-muted-foreground"
                  >
                    {copy("eventType")}
                  </label>
                  <select
                    id={`${idPrefix}-trigger-${index}-event`}
                    data-testid={`${idPrefix}-trigger-${index}-event`}
                    value={trigger.eventType}
                    disabled={disabled}
                    onChange={(e) => patch(index, { eventType: e.target.value })}
                    className={inputClass}
                  >
                    <option value="">{copy("selectEvent")}</option>
                    {trigger.eventType &&
                      !eventOptions.some((e) => e.value === trigger.eventType) && (
                        <option value={trigger.eventType}>{trigger.eventType}</option>
                      )}
                    {eventOptions
                      .filter((e) => e.value === trigger.eventType || !usedEvents.has(e.value))
                      .map((e) => (
                        <option key={e.value} value={e.value}>
                          {e.label}
                        </option>
                      ))}
                  </select>
                  {isFlow && (
                    <FlowEventFields
                      trigger={trigger as FlowEventDraft}
                      onChange={(next) => replaceAt(index, next)}
                      idPrefix={`${idPrefix}-trigger-${index}`}
                      disabled={disabled}
                      targetsTriggeringDevice={allEvents}
                    />
                  )}
                </div>
              )}

              {trigger.kind === "webhook" && isFlow && (
                <FlowWebhookFields
                  trigger={trigger as FlowWebhookDraft}
                  onChange={(next) => replaceAt(index, next)}
                  idPrefix={`${idPrefix}-trigger-${index}`}
                  disabled={disabled}
                  partnerWide={partnerWide}
                />
              )}
              {trigger.kind === "webhook" && (
                <p className="mt-2 text-xs text-muted-foreground">{copy("webhookHelp")}</p>
              )}

              {issues.length > 0 && (
                <p
                  role="alert"
                  data-testid={`${idPrefix}-trigger-${index}-error`}
                  className={`mt-2 text-xs ${
                    issues.some((i) => i.blocking) ? "text-destructive-ink" : "text-warning-ink"
                  }`}
                >
                  {issues.map((i) => issueText(i.code)).join(" ")}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {listIssues.length > 0 && (
        <p role="alert" data-testid={`${idPrefix}-triggers-error`} className="mt-2 text-xs text-destructive-ink">
          {Array.from(new Set(listIssues.map((i) => issueText(i.code)))).join(" ")}
        </p>
      )}

      <div className="mt-4 max-w-xs">
        <label
          htmlFor={`${idPrefix}-quiet-period`}
          className="text-xs font-medium text-muted-foreground"
        >
          {copy("quietPeriod")}
        </label>
        <input
          id={`${idPrefix}-quiet-period`}
          data-testid={`${idPrefix}-quiet-period`}
          type="number"
          inputMode="numeric"
          min={QUIET_PERIOD_MINUTES.min}
          max={QUIET_PERIOD_MINUTES.max}
          step={1}
          value={Number.isFinite(quietPeriodMinutes) ? quietPeriodMinutes : ""}
          disabled={disabled}
          aria-describedby={`${idPrefix}-quiet-help`}
          aria-invalid={quietInvalid || undefined}
          onChange={(e) =>
            emit(triggers, e.target.value === "" ? Number.NaN : Number(e.target.value))
          }
          className={inputClass}
        />
        <p id={`${idPrefix}-quiet-help`} className="mt-1 text-xs text-muted-foreground">
          {copy("quietPeriodHelp")}
        </p>
        {quietSkipsRuns && (
          <div data-testid={`${idPrefix}-quiet-skips`} className="mt-2 space-y-2 rounded-md border border-warning/30 bg-warning/15 p-2 text-xs text-warning-ink">
            <p role="status">
              {copy("quietPeriodSkipsRuns", {
                distance: formatNumber(runDistance, { style: "unit", unit: "minute", unitDisplay: "long" }),
              })}
            </p>
            {!disabled && (
              <button
                type="button"
                data-testid={`${idPrefix}-quiet-skips-fix`}
                onClick={() => emit(triggers, 0)}
                className="rounded-md border border-warning/30 bg-background px-2 py-1 font-medium text-foreground hover:bg-muted"
              >
                {copy("quietPeriodSetZero")}
              </button>
            )}
          </div>
        )}
        {quietInvalid && (
          <p role="alert" data-testid={`${idPrefix}-quiet-error`} className="mt-1 text-xs text-destructive-ink">
            {copy("errQuietPeriod", {
              min: QUIET_PERIOD_MINUTES.min,
              max: QUIET_PERIOD_MINUTES.max,
            })}
          </p>
        )}
      </div>

      <ConfirmDialog
        open={confirmRemoveIndex !== null}
        onClose={() => setConfirmRemoveIndex(null)}
        onConfirm={() => confirmRemoveIndex !== null && removeAt(confirmRemoveIndex)}
        title={copy("removeLastTitle")}
        message={copy("removeLastMessage")}
        confirmLabel={copy("removeLastConfirm")}
        confirmTestId={`${idPrefix}-remove-last-confirm`}
        variant="warning"
      />
    </div>
  );
}

export interface FlowTriggerListProps {
  triggers: FlowFormTrigger[];
  quietPeriodMinutes: number;
  onChange: (triggers: FlowFormTrigger[], quietPeriodMinutes: number) => void;
  disabled?: boolean;
  idPrefix: string;
  partnerWide: boolean;
  issues?: FlowIssue[];
}

/**
 * The list for host `flow`, typed to the flow form's triggers. Every edit the
 * flow host makes keeps a trigger in the flow shape (it starts from one and is
 * replaced only by one), so the cast at this boundary is the only one.
 */
export function FlowTriggerList({ triggers, onChange, ...rest }: FlowTriggerListProps) {
  return (
    <AutomationTriggerList
      host="flow"
      triggers={triggers}
      onChange={(next, quiet) => onChange(next as FlowFormTrigger[], quiet)}
      {...rest}
    />
  );
}
