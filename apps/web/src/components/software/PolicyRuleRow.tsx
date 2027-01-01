import { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import type { UseFormReturn } from "react-hook-form";
import type { SoftwarePolicyRuleMode, SoftwareRuleList } from "@breeze/shared";
import { i18n } from "@/lib/i18n";
import { formatDate } from "@/lib/dateTimeFormat";
import type { PolicyFormValues } from "./PolicyForm";
import { listDenies, type PolicyRuleValues } from "./policyRuleRows";

const FIELD =
  "h-8 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring";

/** The start of a stored denial, while the row still matches what it did; a changed match is a new denial. */
function deniedSince(rule: PolicyRuleValues): string | null {
  const stored = rule.stored;
  if (typeof stored?.since !== "string" || Number.isNaN(Date.parse(stored.since))) return null;
  const same = (["name", "vendor", "minVersion", "maxVersion", "catalogId"] as const).every(
    (key) => (rule[key] ?? "").trim() === (typeof stored[key] === "string" ? stored[key].trim() : ""),
  );
  return same ? stored.since : null;
}

/** One rule of a software policy, in whichever of its lists it is. */
export function PolicyRuleRow({
  form: { register },
  list,
  index,
  mode,
  modeChanged,
  rule,
  canArmRemoval,
  catalogOptions,
  error,
  onEdit,
  removeLabel,
  removeDisabled = false,
  onRemove,
}: {
  form: UseFormReturn<PolicyFormValues>;
  list: SoftwareRuleList;
  index: number;
  mode: SoftwarePolicyRuleMode;
  /** Under another mode than the stored one a denial starts anew. */
  modeChanged: boolean;
  rule: PolicyRuleValues;
  canArmRemoval: boolean;
  catalogOptions: (linked?: string) => Array<{ id: string; label: string }>;
  /** What is wrong with this row; it is read with its name. */
  error?: string;
  onEdit?: () => void;
  removeLabel: string;
  removeDisabled?: boolean;
  /** Left out where the policy is only shown. */
  onRemove?: () => void;
}) {
  // The software rules keep the test ids they always had.
  const prefix = list === "software" ? "policy-rule" : `policy-${list}`;
  const denies = listDenies(list, mode);
  const since = denies && !modeChanged ? deniedSince(rule) : null;
  const errorId = `${prefix}-error-${index}`;
  const reasonId = `${prefix}-auto-remove-reason-${index}`;
  const input = (key: "name" | "vendor" | "minVersion" | "maxVersion" | "reason", label: string, maxLength: number) => (
    <input
      placeholder={label}
      aria-label={label}
      maxLength={maxLength}
      className={FIELD}
      {...(key === "name" && error ? { "aria-invalid": true, "aria-describedby": errorId } : {})}
      {...register(`${list}.${index}.${key}`)}
    />
  );
  return (
    <div
      className="flex items-center gap-2 rounded-md border bg-muted/20 px-3 py-2"
      data-rule-row={index}
      data-testid={`${prefix}-row-${index}`}
      onChange={onEdit}
    >
      <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2 md:grid-cols-6">
        {input("name", i18n.t("policies:software.policyForm.name"), 500)}
        {input("vendor", i18n.t("policies:software.policyForm.vendor"), 200)}
        {input("minVersion", i18n.t("policies:software.policyForm.minVer"), 100)}
        {input("maxVersion", i18n.t("policies:software.policyForm.maxVer"), 100)}
        {input("reason", i18n.t("policies:software.policyForm.reason"), 1000)}
        <select
          className={FIELD}
          title={i18n.t("policies:software.policyForm.catalogLink")}
          data-testid={list === "software" ? `software-rule-catalog-${index}` : `${prefix}-catalog-${index}`}
          {...register(`${list}.${index}.catalogId`)}
        >
          <option value="">{i18n.t("policies:software.policyForm.catalogLinkNone")}</option>
          {/* A link stays in sight without its package in the list. One keyed array: when the
              list arrives, the browser keeps the chosen option instead of falling back to None. */}
          {catalogOptions(rule.catalogId).map((item) => (
            <option key={item.id} value={item.id}>{item.label}</option>
          ))}
        </select>
        {denies && (
          <div className="sm:col-span-2 md:col-span-6">
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                className="h-4 w-4 rounded border-border"
                data-testid={`${prefix}-auto-remove-${index}`}
                disabled={!canArmRemoval && !rule.autoRemove}
                aria-describedby={!canArmRemoval ? reasonId : undefined}
                {...register(`${list}.${index}.autoRemove`)}
              />
              <span>
                {i18n.t("policies:software.policyForm.autoRemove")}
                <span className="ml-1 text-muted-foreground">
                  {i18n.t("policies:software.policyForm.autoRemoveHelp")}
                </span>
              </span>
            </label>
            {/* Shown on an armed rule too: editing its name, vendor or versions
                re-arms it, which also needs execute. */}
            {!canArmRemoval && (
              <p id={reasonId} data-testid={reasonId} className="text-xs text-muted-foreground">
                {i18n.t("errors:ARM_REMOVE_EXECUTE_DENIED")}
              </p>
            )}
          </div>
        )}
        {list === "software" && mode === "allowlist" && (
          <label className="flex items-center gap-2 text-xs sm:col-span-2 md:col-span-6">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-border"
              data-testid={`policy-rule-permitted-${index}`}
              {...register(`software.${index}.permittedOnly`)}
            />
            <span>
              {i18n.t("policies:software.policyForm.permittedOnly")}
              <span className="ml-1 text-muted-foreground">
                {i18n.t("policies:software.policyForm.permittedOnlyHelp")}
              </span>
            </span>
          </label>
        )}
        {since && (
          <p className="text-xs text-muted-foreground sm:col-span-2 md:col-span-6">
            {i18n.t("policies:software.oppositeRules.deniedSince", { date: formatDate(since) })}
          </p>
        )}
        {error && (
          <p id={errorId} className="text-xs text-destructive sm:col-span-2 md:col-span-6">{error}</p>
        )}
      </div>
      {onRemove && (
        <button
          type="button"
          data-rule-remove=""
          data-testid={`${prefix}-remove-${index}`}
          onClick={onRemove}
          disabled={removeDisabled}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-destructive hover:bg-muted disabled:opacity-30"
          title={removeLabel}
          aria-label={removeLabel}
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

type FocusTarget = { row: number } | { afterRemoved: number };

/**
 * Moves the focus once the rows are drawn: to the name of a row, by its index in
 * the list, or to what follows a removed one, by its place among the drawn rows.
 */
export function useRuleRowFocus<E extends HTMLElement>() {
  const container = useRef<E>(null);
  const [target, setTarget] = useState<FocusTarget | null>(null);
  useEffect(() => {
    if (!target || !container.current) return;
    const rows = [...container.current.querySelectorAll<HTMLElement>("[data-rule-row]")];
    const nameIn = (row: HTMLElement | undefined) => row?.querySelector<HTMLElement>("input");
    if ("row" in target) {
      nameIn(rows.find((row) => row.dataset.ruleRow === String(target.row)))?.focus();
      return;
    }
    const next = rows[target.afterRemoved] ?? rows.at(-1);
    const remove = next?.querySelector<HTMLButtonElement>("[data-rule-remove]:not(:disabled)");
    (remove ?? nameIn(next) ?? container.current.querySelector<HTMLElement>("[data-rule-add]"))?.focus();
  }, [target]);
  return { container, focusRule: setTarget };
}
