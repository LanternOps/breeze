import { useMemo, useState } from "react";
import { Plus, Trash2, Clock, Radio, Webhook } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  POLICY_AUTOMATION_EVENT_TYPES,
  MAX_TRIGGERS,
  MAX_SCHEDULE_TRIGGERS,
  QUIET_PERIOD_MINUTES,
  jobTriggerInputListSchema,
  quietPeriodMinutesSchema,
  isJobTriggerLimitIssue,
  type JobTriggerInput,
  type PolicyAutomationEventType,
} from "@breeze/shared";
import { EventRateLimitNote } from "@/components/automations/runTriggers";
import TimezoneSelect from "@/components/shared/TimezoneSelect";
import { ConfirmDialog } from "@/components/shared/ConfirmDialog";

/**
 * The trigger list of one job (#13824). Controlled: every edit goes out through
 * `onChange` into the owner's item state and is written by the owner's single
 * Save (settings rule 7: no per-list save). An empty list means manual.
 * Hosts: a configuration policy automation item, and later a flow (which also
 * allows one webhook trigger).
 */
export type TriggerDraft = JobTriggerInput;
export type TriggerListHost = "config_policy" | "flow";

const NS = "configurationPolicies.featureTabs.automationTab";

export const DEFAULT_SCHEDULE_CRON = "0 */6 * * *";
export const DEFAULT_TIMEZONE = "UTC";

export const cronPresets = [
  { labelKey: `${NS}.every5Min`, value: "*/5 * * * *" },
  { labelKey: `${NS}.everyHour`, value: "0 * * * *" },
  { labelKey: `${NS}.every6Hours`, value: "0 */6 * * *" },
  { labelKey: `${NS}.dailyAtMidnight`, value: "0 0 * * *" },
  { labelKey: `${NS}.weekdaysAt9am`, value: "0 9 * * 1-5" },
  { labelKey: `${NS}.weeklySunday`, value: "0 0 * * 0" },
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
  const parsed = jobTriggerInputListSchema(host).safeParse(triggers);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const index = typeof issue.path[0] === "number" ? issue.path[0] : null;
      const field = issue.path[1];
      let code: IssueCode = "invalid";
      let blocking = true;
      if (isJobTriggerLimitIssue(issue)) {
        const tooManySchedules = issue.message.includes("schedule");
        code = tooManySchedules ? "scheduleLimit" : "limit";
      } else if (index === null) code = "limit";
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
}

export default function AutomationTriggerList({
  host,
  triggers,
  quietPeriodMinutes,
  onChange,
  disabled = false,
  idPrefix,
}: AutomationTriggerListProps) {
  const { t } = useTranslation("policies");
  const [confirmRemoveIndex, setConfirmRemoveIndex] = useState<number | null>(null);

  const { triggerIssues, quietInvalid } = useMemo(
    () => validateTriggers(host, triggers, quietPeriodMinutes),
    [host, triggers, quietPeriodMinutes],
  );

  const scheduleCount = triggers.filter((tr) => tr.kind === "schedule").length;
  const usedEvents = new Set(
    triggers.flatMap((tr) => (tr.kind === "event" ? [tr.eventType] : [])),
  );
  const nextFreeEvent = eventTypes.find((e) => !usedEvents.has(e.value));
  const atCap = triggers.length >= MAX_TRIGGERS;
  const hasWebhook = triggers.some((tr) => tr.kind === "webhook");

  const emit = (next: TriggerDraft[], quiet = quietPeriodMinutes) => onChange(next, quiet);
  const patch = (index: number, change: Partial<TriggerDraft>) =>
    emit(triggers.map((tr, i) => (i === index ? ({ ...tr, ...change } as TriggerDraft) : tr)));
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
        return t(/* i18n-dynamic */ `${NS}.errTriggerLimit`, { max: MAX_TRIGGERS });
      case "scheduleLimit":
        return t(/* i18n-dynamic */ `${NS}.errScheduleLimit`, { max: MAX_SCHEDULE_TRIGGERS });
      case "cron":
        return t(/* i18n-dynamic */ `${NS}.errCron`);
      case "timezone":
        return t(/* i18n-dynamic */ `${NS}.errTimezone`);
      case "eventRequired":
        return t(/* i18n-dynamic */ `${NS}.errEventRequired`);
      case "eventDuplicate":
        return t(/* i18n-dynamic */ `${NS}.errEventDuplicate`);
      case "eventUnsupported":
        return t(/* i18n-dynamic */ `${NS}.errEventUnsupported`);
      default:
        return t(/* i18n-dynamic */ `${NS}.errTriggerInvalid`);
    }
  };

  const listIssues = triggerIssues.filter((i) => i.index === null || i.code === "limit" || i.code === "scheduleLimit");
  const rowIssues = (index: number) =>
    triggerIssues.filter((i) => i.index === index && i.code !== "limit" && i.code !== "scheduleLimit");

  return (
    <div data-testid={`${idPrefix}-triggers`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="text-xs font-medium text-muted-foreground">
          {t(/* i18n-dynamic */ `${NS}.triggers`)}
        </label>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            data-testid={`${idPrefix}-add-schedule`}
            disabled={disabled || atCap || scheduleCount >= MAX_SCHEDULE_TRIGGERS}
            onClick={() =>
              emit([
                ...triggers,
                { kind: "schedule", cron: DEFAULT_SCHEDULE_CRON, timezone: DEFAULT_TIMEZONE },
              ])
            }
            className={addButtonClass}
          >
            <Plus className="h-3 w-3" />
            {t(/* i18n-dynamic */ `${NS}.addSchedule`)}
          </button>
          <button
            type="button"
            data-testid={`${idPrefix}-add-event`}
            disabled={disabled || atCap || !nextFreeEvent}
            onClick={() =>
              nextFreeEvent &&
              emit([...triggers, { kind: "event", eventType: nextFreeEvent.value }])
            }
            className={addButtonClass}
          >
            <Plus className="h-3 w-3" />
            {t(/* i18n-dynamic */ `${NS}.addEvent`)}
          </button>
          {host === "flow" && (
            <button
              type="button"
              data-testid={`${idPrefix}-add-webhook`}
              disabled={disabled || atCap || hasWebhook}
              onClick={() => emit([...triggers, { kind: "webhook" }])}
              className={addButtonClass}
            >
              <Plus className="h-3 w-3" />
              {t(/* i18n-dynamic */ `${NS}.addWebhook`)}
            </button>
          )}
        </div>
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{t(/* i18n-dynamic */ `${NS}.triggersHelp`)}</p>

      {triggers.length === 0 && (
        <p
          data-testid={`${idPrefix}-empty`}
          className="mt-2 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground"
        >
          {t(/* i18n-dynamic */ `${NS}.noTriggers`)}
        </p>
      )}

      {triggers.length > 0 && triggers.every((trigger) => trigger.kind === "event") && (
        <EventRateLimitNote className="mt-2" />
      )}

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
                  {t(/* i18n-dynamic */ `${NS}.${trigger.kind}`)}
                </span>
                <button
                  type="button"
                  data-testid={`${idPrefix}-trigger-${index}-remove`}
                  disabled={disabled}
                  onClick={() => requestRemove(index)}
                  aria-label={t(/* i18n-dynamic */ `${NS}.removeTrigger`, { number: index + 1 })}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-destructive hover:bg-destructive/10 disabled:opacity-50"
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
                      {t(/* i18n-dynamic */ `${NS}.cronExpression`)}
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
                          {t(/* i18n-dynamic */ preset.labelKey)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label
                      htmlFor={`${idPrefix}-trigger-${index}-timezone`}
                      className="text-xs font-medium text-muted-foreground"
                    >
                      {t(/* i18n-dynamic */ `${NS}.timezone`)}
                    </label>
                    <div className="mt-1">
                      <TimezoneSelect
                        id={`${idPrefix}-trigger-${index}-timezone`}
                        label={t(/* i18n-dynamic */ `${NS}.timezone`)}
                        value={trigger.timezone || DEFAULT_TIMEZONE}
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
                    {t(/* i18n-dynamic */ `${NS}.eventType`)}
                  </label>
                  <select
                    id={`${idPrefix}-trigger-${index}-event`}
                    data-testid={`${idPrefix}-trigger-${index}-event`}
                    value={trigger.eventType}
                    disabled={disabled}
                    onChange={(e) => patch(index, { eventType: e.target.value })}
                    className={inputClass}
                  >
                    <option value="">{t(/* i18n-dynamic */ `${NS}.selectEvent`)}</option>
                    {trigger.eventType &&
                      !eventTypes.some((e) => e.value === trigger.eventType) && (
                        <option value={trigger.eventType}>{trigger.eventType}</option>
                      )}
                    {eventTypes
                      .filter((e) => e.value === trigger.eventType || !usedEvents.has(e.value))
                      .map((e) => (
                        <option key={e.value} value={e.value}>
                          {t(/* i18n-dynamic */ e.labelKey)}
                        </option>
                      ))}
                  </select>
                </div>
              )}

              {trigger.kind === "webhook" && (
                <p className="mt-2 text-xs text-muted-foreground">{t(/* i18n-dynamic */ `${NS}.webhookHelp`)}</p>
              )}

              {issues.length > 0 && (
                <p
                  role="alert"
                  data-testid={`${idPrefix}-trigger-${index}-error`}
                  className={`mt-2 text-xs ${
                    issues.some((i) => i.blocking) ? "text-destructive" : "text-yellow-700"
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
        <p role="alert" data-testid={`${idPrefix}-triggers-error`} className="mt-2 text-xs text-destructive">
          {Array.from(new Set(listIssues.map((i) => issueText(i.code)))).join(" ")}
        </p>
      )}

      <div className="mt-4 max-w-xs">
        <label
          htmlFor={`${idPrefix}-quiet-period`}
          className="text-xs font-medium text-muted-foreground"
        >
          {t(/* i18n-dynamic */ `${NS}.quietPeriod`)}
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
          {t(/* i18n-dynamic */ `${NS}.quietPeriodHelp`)}
        </p>
        {quietInvalid && (
          <p role="alert" data-testid={`${idPrefix}-quiet-error`} className="mt-1 text-xs text-destructive">
            {t(/* i18n-dynamic */ `${NS}.errQuietPeriod`, {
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
        title={t(/* i18n-dynamic */ `${NS}.removeLastTitle`)}
        message={t(/* i18n-dynamic */ `${NS}.removeLastMessage`)}
        confirmLabel={t(/* i18n-dynamic */ `${NS}.removeLastConfirm`)}
        confirmTestId={`${idPrefix}-remove-last-confirm`}
        variant="warning"
      />
    </div>
  );
}
