import { useTranslation } from "react-i18next";
import type { FlowFormTrigger } from "@breeze/shared";
import { eventDeviceBehavior } from "@/components/flows/editor/eventDeviceHelp";

/**
 * The fields only a flow trigger has (#13824 B2b), rendered inside a row of
 * `AutomationTriggerList` for host `flow`. Each edit hands the whole trigger
 * back, so a cleared optional field (device path, resolver) leaves the trigger
 * instead of being stored empty, and every other field (the id included) is
 * kept as it was.
 */

type FlowEventDraft = Extract<FlowFormTrigger, { kind: "event" }>;
type FlowWebhookDraft = Extract<FlowFormTrigger, { kind: "webhook" }>;
type FilterValue = string | number | boolean;

const inputClass =
  "mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60";
const labelClass = "text-xs font-medium text-muted-foreground";
const smallButtonClass = "rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50";

/**
 * Where an event's actions run, and a scalar equality filter (each field must
 * equal its value; none: every event of the type). The device line is shown
 * only while every trigger is an event, because only then do the actions run
 * on the device that raised the event.
 */
export function FlowEventFields({
  trigger,
  onChange,
  idPrefix,
  disabled,
  targetsTriggeringDevice,
}: {
  trigger: FlowEventDraft;
  onChange: (trigger: FlowEventDraft) => void;
  idPrefix: string;
  disabled: boolean;
  targetsTriggeringDevice: boolean;
}) {
  const { t } = useTranslation("flows");
  const noDevice = eventDeviceBehavior(trigger.eventType);
  const rows = Object.entries(trigger.filter);
  const setRows = (next: Array<[string, FilterValue]>) => onChange({ ...trigger, filter: Object.fromEntries(next) });

  return (
    <div className="mt-3 space-y-2">
      {targetsTriggeringDevice && (
        <p className="text-xs text-muted-foreground">
          {t("flowEditor.form.trigger.eventDeviceHelp")}
          {noDevice === "no_run" && (
            <span data-testid={`${idPrefix}-no-device`}> {t("flowEditor.form.trigger.eventNoDeviceNoRun")}</span>
          )}
          {noDevice === "fails" && (
            <span data-testid={`${idPrefix}-no-device`}> {t("flowEditor.form.trigger.eventNoDeviceFails")}</span>
          )}
        </p>
      )}
      <div className="space-y-2" data-testid={`${idPrefix}-filter`}>
        <p className={labelClass}>{t("flowEditor.form.trigger.filter")}</p>
        <p className="text-xs text-muted-foreground">{t("flowEditor.form.trigger.filterHelp")}</p>
        {rows.map(([key, value], i) => (
          <div key={i} className="flex gap-2">
            <input
              className={`${inputClass} mt-0 font-mono`}
              aria-label={t("flowEditor.form.trigger.filterKey")}
              value={key}
              disabled={disabled}
              data-testid={`${idPrefix}-filter-${i}-key`}
              onChange={(e) => setRows(rows.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))}
            />
            <input
              className={`${inputClass} mt-0`}
              aria-label={t("flowEditor.form.trigger.filterValue")}
              value={String(value)}
              disabled={disabled}
              data-testid={`${idPrefix}-filter-${i}-value`}
              onChange={(e) => setRows(rows.map((r, j) => (j === i ? [r[0], e.target.value] : r)))}
            />
            <button
              type="button"
              className={smallButtonClass}
              disabled={disabled}
              data-testid={`${idPrefix}-filter-${i}-remove`}
              onClick={() => setRows(rows.filter((_, j) => j !== i))}
            >
              {t("flowEditor.form.remove")}
            </button>
          </div>
        ))}
        <button
          type="button"
          className={smallButtonClass}
          disabled={disabled}
          data-testid={`${idPrefix}-filter-add`}
          onClick={() => {
            // A distinct placeholder key: two empty keys would collapse into one row.
            let n = rows.length + 1;
            while (rows.some(([k]) => k === `field${n}`)) n += 1;
            setRows([...rows, [`field${n}`, ""]]);
          }}
        >
          {t("flowEditor.form.trigger.filterAdd")}
        </button>
      </div>
    </div>
  );
}

/**
 * The webhook's auth mode (HMAC signature or a token header), the device path
 * (where the body names devices; a delivery only narrows each step to those of
 * its own devices) and, on a partner-wide flow, how the body names the
 * organization. The secret itself is never part of the document: it is
 * created and rotated on the flow's Webhook tab.
 */
export function FlowWebhookFields({
  trigger,
  onChange,
  idPrefix,
  disabled,
  partnerWide,
}: {
  trigger: FlowWebhookDraft;
  onChange: (trigger: FlowWebhookDraft) => void;
  idPrefix: string;
  disabled: boolean;
  partnerWide: boolean;
}) {
  const { t } = useTranslation("flows");
  const { devicePath: _devicePath, ...withoutDevicePath } = trigger;
  const resolver = trigger.orgResolver;
  const path = resolver?.path ?? "";
  // Two shapes (validators/flows.ts): an external system's identifier, or a Breeze organization id.
  const isBreezeOrg = resolver !== undefined && "kind" in resolver;
  const system = resolver && "system" in resolver ? resolver.system : "";

  return (
    <div className="mt-2 space-y-3">
      <div className="grid gap-3 md:grid-cols-2">
        <div>
          <label htmlFor={`${idPrefix}-auth`} className={labelClass}>
            {t("webhook.authMode.label")}
          </label>
          <select
            id={`${idPrefix}-auth`}
            className={inputClass}
            value={trigger.auth}
            disabled={disabled}
            data-testid={`${idPrefix}-auth`}
            onChange={(e) => onChange({ ...trigger, auth: e.target.value === "token" ? "token" : "hmac" })}
          >
            <option value="hmac">{t("webhook.authMode.hmac")}</option>
            <option value="token">{t("webhook.authMode.token")}</option>
          </select>
        </div>
        <div>
          <label htmlFor={`${idPrefix}-device-path`} className={labelClass}>
            {t("flowEditor.form.triggers.devicePath")}
          </label>
          <input
            id={`${idPrefix}-device-path`}
            className={`${inputClass} font-mono`}
            placeholder="body.deviceIds"
            value={trigger.devicePath ?? ""}
            disabled={disabled}
            aria-describedby={`${idPrefix}-device-path-help`}
            data-testid={`${idPrefix}-device-path`}
            onChange={(e) =>
              onChange(e.target.value === "" ? withoutDevicePath : { ...trigger, devicePath: e.target.value })
            }
          />
          <p id={`${idPrefix}-device-path-help`} className="mt-1 text-xs text-muted-foreground">
            {t("flowEditor.form.triggers.devicePathHelp")}
          </p>
        </div>
      </div>
      {partnerWide && (
        <div className="grid gap-3 md:grid-cols-2">
          <p className="text-xs text-muted-foreground md:col-span-2">{t("flowEditor.form.trigger.resolverHelp")}</p>
          <div>
            <label htmlFor={`${idPrefix}-resolver-path`} className={labelClass}>
              {t("flowEditor.form.trigger.resolverPath")}
            </label>
            <input
              id={`${idPrefix}-resolver-path`}
              className={`${inputClass} font-mono`}
              placeholder="body.customer.id"
              value={path}
              disabled={disabled}
              data-testid={`${idPrefix}-resolver-path`}
              onChange={(e) =>
                onChange({
                  ...trigger,
                  orgResolver: isBreezeOrg
                    ? { path: e.target.value, kind: "breeze_org_id" }
                    : { path: e.target.value, system },
                })
              }
            />
          </div>
          <div>
            <label htmlFor={`${idPrefix}-resolver-kind`} className={labelClass}>
              {t("flowEditor.form.trigger.resolverKind")}
            </label>
            <select
              id={`${idPrefix}-resolver-kind`}
              className={inputClass}
              value={isBreezeOrg ? "breeze_org_id" : "system"}
              disabled={disabled}
              data-testid={`${idPrefix}-resolver-kind`}
              onChange={(e) =>
                onChange({
                  ...trigger,
                  orgResolver:
                    e.target.value === "breeze_org_id" ? { path, kind: "breeze_org_id" } : { path, system: "" },
                })
              }
            >
              <option value="system">{t("flowEditor.form.trigger.resolverKindSystem")}</option>
              <option value="breeze_org_id">{t("flowEditor.form.trigger.resolverKindBreezeOrg")}</option>
            </select>
          </div>
          {!isBreezeOrg && (
            <div>
              <label htmlFor={`${idPrefix}-resolver-system`} className={labelClass}>
                {t("flowEditor.form.trigger.resolverSystem")}
              </label>
              <input
                id={`${idPrefix}-resolver-system`}
                className={`${inputClass} font-mono`}
                value={system}
                disabled={disabled}
                data-testid={`${idPrefix}-resolver-system`}
                onChange={(e) => onChange({ ...trigger, orgResolver: { path, system: e.target.value } })}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
