import { useId, useMemo, useRef } from "react";
import { Braces, AlertTriangle } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  BUILTIN_INSTALLER_VARIABLES,
  customFieldToken,
  findUnknownTokens,
  installerGroupLabel,
  type InstallerVariable,
  type InstallerVariableGroup,
} from "@/lib/installerVariables";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { findVariableTokens, variableToken } from "@breeze/shared";
import type { TenantVariableEntry } from "@/lib/tenantVariableTokens";
import { VariableMenu } from "../scripts/TenantVariableMenu";
export interface DeviceCustomField {
  fieldKey: string;
  name: string;
}
interface VariableInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** Device custom-field definitions, offered under "Custom fields" in the menu. */
  customFields?: DeviceCustomField[];
  /** Tenant variables (#3409), offered under "Variables" as `{{var.<key>}}`. */
  tenantVariables?: TenantVariableEntry[];
  /** Applied as the input's `id` so a parent `<label htmlFor>` can associate a visible label. */
  id?: string;
  "aria-describedby"?: string;
  /** Parent-driven validation failure (e.g. malformed URL): marks the input invalid. */
  invalid?: boolean;
  className?: string;
}
/**
 * A menu row. `disabled` covers secret tenant variables: PR 2 has no channel to
 * deliver a secret value, so it rejects a secret token at save time — the
 * picker must not be able to write one.
 */
type VariableMenuEntry = InstallerVariable & {
  disabled?: boolean;
  hint?: string;
};
const GROUP_ORDER: InstallerVariableGroup[] = [
  "Organization",
  "Site",
  "Device",
  "Custom fields",
  "Variables",
];
/**
 * A single-line text input for installer URLs / silent args that accepts
 * `{{...}}` deploy-time variables. Adds an "Insert variable" menu
 * (`VariableMenu`) and a live warning when the string contains a token the resolver won't recognize.
 */
export default function VariableInput({
  value,
  onChange,
  placeholder,
  customFields = [],
  tenantVariables = [],
  id,
  className,
  invalid = false,
  "aria-describedby": ariaDescribedBy,
}: VariableInputProps) {
  useTranslation("policies");
  const inputRef = useRef<HTMLInputElement>(null);
  // Tab into a field selects all of its text. A variable then goes after the
  // text: only a selection that the person made is replaced.
  const selectedByTab = useRef(false);
  const pressed = useRef(false);
  const warnId = useId();
  // Its own id so a template carrying BOTH an unknown token and a secret one
  // announces both — a single shared id would drop whichever paragraph lost.
  const secretWarnId = useId();
  const knownKeys = useMemo(
    () => new Set(customFields.map((f) => f.fieldKey)),
    [customFields],
  );
  const knownVariableKeys = useMemo(
    () => new Set(tenantVariables.map((v) => v.key)),
    [tenantVariables],
  );
  // The picker disables secret rows, but nothing stopped a secret token being
  // typed by hand — it passed validation here (the key IS known) and then
  // failed the deploy on every device, because softwareDeployment.ts omits
  // secrets from the substitution map entirely. Flagged separately from
  // `unknownTokens` so the message can say "secret" rather than "unknown".
  // findVariableTokens carries the `(?<!\$)` lookbehind, so a `${{var.x}}`
  // is not reported here — findUnknownTokens flags that one as unknown.
  const secretVariableKeys = useMemo(
    () => new Set(tenantVariables.filter((v) => v.isSecret).map((v) => v.key)),
    [tenantVariables],
  );
  const secretTokens = useMemo(
    () =>
      findVariableTokens(value)
        .filter((key) => secretVariableKeys.has(key))
        .map(variableToken),
    [value, secretVariableKeys],
  );
  const variables = useMemo<VariableMenuEntry[]>(() => {
    const custom: VariableMenuEntry[] = customFields.map((f) => ({
      token: customFieldToken(f.fieldKey),
      label: f.name || f.fieldKey,
      group: "Custom fields",
      example: f.fieldKey,
    }));
    const tenant: VariableMenuEntry[] = tenantVariables.map((v) => ({
      token: variableToken(v.key),
      label: v.description || v.key,
      group: "Variables",
      example: v.key,
      disabled: v.isSecret,
      hint: v.isSecret
        ? i18n.t("policies:software.variableInput.secretUnavailable")
        : undefined,
    }));
    return [...BUILTIN_INSTALLER_VARIABLES, ...custom, ...tenant];
  }, [customFields, tenantVariables]);
  const grouped = useMemo(() => {
    const map = new Map<InstallerVariableGroup, VariableMenuEntry[]>();
    for (const v of variables) {
      const list = map.get(v.group) ?? [];
      list.push(v);
      map.set(v.group, list);
    }
    return GROUP_ORDER.map((g) => [g, map.get(g) ?? []] as const).filter(
      ([, l]) => l.length > 0,
    );
  }, [variables]);
  // Custom-field keys and tenant-variable keys both load async; until they
  // arrive, accept those tokens on structure alone so a slow (or failed) fetch
  // never flags a valid `{{device.customField.x}}` / `{{var.x}}`.
  const unknownTokens = useMemo(
    () =>
      findUnknownTokens(value, knownKeys, {
        requireKnownCustomKeys: knownKeys.size > 0,
        variableKeys: knownVariableKeys,
        requireKnownVariableKeys: knownVariableKeys.size > 0,
      }),
    [value, knownKeys, knownVariableKeys],
  );
  const hasTokenWarning = unknownTokens.length > 0 || secretTokens.length > 0;
  const insert = (token: string) => {
    const el = inputRef.current;
    let start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    if (selectedByTab.current && start === 0 && end === value.length) start = end;
    const next = value.slice(0, start) + token + value.slice(end);
    onChange(next);
    el?.focus();
    // The caret goes behind the token once the field holds the new text.
    requestAnimationFrame(() => {
      const caret = start + token.length;
      el?.setSelectionRange(caret, caret);
    });
  };
  return (
    <div className="relative">
      <div className="flex items-stretch gap-2">
        <input
          ref={inputRef}
          id={id}
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onFocus={() => {
            selectedByTab.current = !pressed.current;
          }}
          onBlur={() => {
            pressed.current = false;
          }}
          onPointerDown={() => {
            pressed.current = true;
            selectedByTab.current = false;
          }}
          onKeyDown={(e) => {
            // The Enter that chose a variable, still held, must not submit the form.
            if (e.key === "Enter" && e.repeat) e.preventDefault();
            if (e.key !== "Tab" && e.key !== "Shift") selectedByTab.current = false;
          }}
          placeholder={placeholder}
          aria-invalid={hasTokenWarning || invalid || undefined}
          aria-describedby={
            cn(
              ariaDescribedBy,
              secretTokens.length > 0 && secretWarnId,
              unknownTokens.length > 0 && warnId,
            ) || undefined
          }
          className={cn(
            "h-10 min-w-0 flex-1 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring",
            (hasTokenWarning || invalid) &&
              "border-destructive/60 focus:ring-destructive/40",
            className,
          )}
        />
        <VariableMenu
          groups={grouped.map(([group, list]) => ({
            id: group.replace(" ", "-"),
            label: installerGroupLabel(group),
            rows: list.map((v) => ({
              id: v.token,
              label: v.label,
              detail: v.token,
              disabled: v.disabled,
              reason: v.hint,
            })),
          }))}
          onSelect={insert}
          trigger={
            <>
              <Braces className="h-4 w-4" />
              <span className="hidden sm:inline">
                {i18n.t("policies:software.variableInput.insertVariable")}
              </span>
            </>
          }
          triggerTitle={i18n.t(
            "policies:software.variableInput.insertADeployTimeVariable",
          )}
          triggerClassName="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-md border bg-background px-3 text-xs font-medium text-muted-foreground hover:bg-muted focus:outline-hidden focus:ring-2 focus:ring-ring"
        />
      </div>

      {secretTokens.length > 0 && (
        <p
          id={secretWarnId}
          className="mt-1 flex items-start gap-1.5 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            {secretTokens.join(", ")}
            {": "}
            {i18n.t("policies:software.variableInput.secretUnavailable")}
          </span>
        </p>
      )}

      {unknownTokens.length > 0 && (
        <p
          id={warnId}
          className="mt-1 flex items-start gap-1.5 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            {i18n.t("policies:software.variableInput.unknownVariable")}
            {unknownTokens.join(", ")}
            {i18n.t(
              "policies:software.variableInput.pickOneFromInsertVariable",
            )}
          </span>
        </p>
      )}
    </div>
  );
}
