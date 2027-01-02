import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Plus, X } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { useTranslation } from "react-i18next";
import { canonicalAppRuleKey } from "@breeze/shared";
export type RingAppAction = "block" | "pin";
/** One per-app rule an Update Ring enforces (#8187); the shape of an entry in
 *  the API's `ringAppRulesSchema`. */
export type RingAppRule = {
  source: string;
  packageId: string;
  displayName?: string;
  action: RingAppAction;
  pinnedVersion?: string;
};
type AppOption = {
  source: string;
  packageId: string;
  vendor: string | null;
  displayName: string;
  inCatalog: boolean;
};
type Props = {
  rules: RingAppRule[];
  onChange: (rules: RingAppRule[]) => void;
};
// Canonical rule identity shared with the API validator and evaluator:
// third_party and custom are one bucket, and a Linux package's apt:/yum:
// prefix is ignored (#9370), so the UI dedupes exactly as validation will.
const ruleKey = (rule: { source: string; packageId: string }) =>
  canonicalAppRuleKey(rule.source, rule.packageId);
type ManualSource = "third_party" | "linux";
/** Enter in a field of the picker: it belongs to the field and must not submit
 *  the form of the ring. An Enter that ends a composed text (Japanese, Chinese,
 *  Korean input) is the input method's: Safari sends it with keyCode 229. */
const takeEnter = (event: KeyboardEvent<HTMLInputElement>, act?: () => void) => {
  if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  act?.();
};
export default function RingAppRulesSection({ rules, onChange }: Props) {
  const { t } = useTranslation(["patches", "common"]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [options, setOptions] = useState<AppOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [manualPackageId, setManualPackageId] = useState("");
  const [manualSource, setManualSource] = useState<ManualSource>("third_party");
  // What the last try to add did; read out, and seen when nothing was added.
  const [result, setResult] = useState<{ kind: "added" | "exists"; application: string } | null>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const pickerWasOpen = useRef(false);
  // The picker takes the focused control along when it closes.
  useEffect(() => {
    if (pickerWasOpen.current && !pickerOpen) addButtonRef.current?.focus();
    pickerWasOpen.current = pickerOpen;
  }, [pickerOpen]);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!pickerOpen) return undefined;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      setLoading(true);
      try {
        const response = await fetchWithAuth(
          `/patches/app-options?search=${encodeURIComponent(search)}`,
        );
        if (response.ok) {
          const payload = await response.json();
          setOptions(Array.isArray(payload.data) ? payload.data : []);
          setLoadError(false);
        } else {
          console.error(
            "Failed to load application options: HTTP",
            response.status,
          );
          setOptions([]);
          setLoadError(true);
        }
      } catch (err) {
        console.error("Failed to load application options:", err);
        setOptions([]);
        setLoadError(true);
      } finally {
        setLoading(false);
      }
    }, 200);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [pickerOpen, search]);
  const exists = (source: string, packageId: string) =>
    rules.some((rule) => ruleKey(rule) === ruleKey({ source, packageId }));
  const addRule = (option: {
    source: string;
    packageId: string;
    displayName?: string;
  }) => {
    const application = option.displayName ?? option.packageId;
    if (exists(option.source, option.packageId)) {
      setResult({ kind: "exists", application });
      return;
    }
    onChange([
      ...rules,
      {
        source: option.source,
        packageId: option.packageId,
        displayName: option.displayName,
        action: "block",
      },
    ]);
    setResult({ kind: "added", application });
    setPickerOpen(false);
    setSearch("");
    setManualPackageId("");
  };
  const addManual = () => {
    const packageId = manualPackageId.trim();
    if (packageId) addRule({ source: manualSource, packageId });
  };
  const updateRule = (key: string, patch: Partial<RingAppRule>) =>
    onChange(
      rules.map((rule) => (ruleKey(rule) === key ? { ...rule, ...patch } : rule)),
    );
  const removeRule = (key: string) => {
    setResult(null);
    onChange(rules.filter((rule) => ruleKey(rule) !== key));
  };
  return (
    <div data-testid="ring-app-rules-section">
      <h3 className="text-sm font-semibold">
        {t("ringAppRules.applicationRules",
        )}
      </h3>
      <p className="mt-1 text-xs text-muted-foreground">
        {t("ringAppRules.blockSpecificApplicationsFromAutomatedPatchingOr",
        )}{" "}
        {t("ringAppRules.scopeNote")}
      </p>

      {rules.length > 0 && (
        <ul className="mt-2 space-y-2">
          {rules.map((rule) => {
            const key = ruleKey(rule);
            return (
              <li
                key={key}
                className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-sm"
              >
                <span className="font-medium">
                  {rule.displayName ?? rule.packageId}
                </span>
                <span className="text-xs text-muted-foreground">
                  {rule.packageId}
                </span>
                {rule.source === "linux" && (
                  <span
                    data-testid={`app-rule-linux-tag-${key}`}
                    className="rounded border px-1.5 text-[10px] uppercase text-muted-foreground"
                  >
                    {t("ringAppRules.linuxPackage")}
                  </span>
                )}
                <select
                  value={rule.action}
                  aria-label={t("ringAppRules.ruleFor", { application: rule.displayName ?? rule.packageId })}
                  data-testid={`app-rule-action-${key}`}
                  onChange={(event) =>
                    updateRule(key, {
                      action: event.target.value as RingAppAction,
                      pinnedVersion:
                        event.target.value === "block"
                          ? undefined
                          : (rule.pinnedVersion ?? ""),
                    })
                  }
                  className="ml-auto h-8 rounded-md border bg-background px-2 text-xs"
                >
                  <option value="block">
                    {t("ringAppRules.blocked",
                    )}
                  </option>
                  <option value="pin">
                    {t("ringAppRules.pinned",
                    )}
                  </option>
                </select>
                {rule.action === "pin" && (
                  <input
                    type="text"
                    placeholder={t("ringAppRules.maxVersion",
                    )}
                    aria-label={t("ringAppRules.maxVersionFor", { application: rule.displayName ?? rule.packageId })}
                    value={rule.pinnedVersion ?? ""}
                    data-testid={`app-rule-pin-version-${key}`}
                    onChange={(event) =>
                      updateRule(key, { pinnedVersion: event.target.value })
                    }
                    className="h-8 w-28 rounded-md border bg-background px-2 text-xs"
                  />
                )}
                {rule.action === "pin" && rule.source === "linux" && (
                  <span className="basis-full text-xs text-muted-foreground">
                    {t("ringAppRules.linuxPinHint")}
                  </span>
                )}
                <button
                  type="button"
                  aria-label={t("ringAppRules.removeRuleFor", { application: rule.displayName ?? rule.packageId })}
                  data-testid={`app-rule-remove-${key}`}
                  onClick={() => removeRule(key)}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <X className="h-4 w-4" />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {rules.some((rule) => rule.action === "pin" && !rule.pinnedVersion?.trim()) && (
        <p className="mt-1 text-xs text-destructive">
          {t("ringAppRules.pinnedApplicationsNeedAVersion",
          )}
        </p>
      )}

      {!pickerOpen ? (
        <button
          type="button"
          ref={addButtonRef}
          data-testid="app-rules-add"
          onClick={() => {
            setResult(null);
            setPickerOpen(true);
          }}
          // The Enter that added a rule, still held, would open the picker again.
          onKeyDown={(event) => {
            if (event.key === "Enter" && event.repeat) event.preventDefault();
          }}
          className="mt-2 inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-xs hover:bg-muted"
        >
          <Plus className="h-3.5 w-3.5" />
          {t("ringAppRules.addApplication",
          )}
        </button>
      ) : (
        <div className="mt-2 rounded-md border p-3">
          <input
            type="text"
            placeholder={t("ringAppRules.searchCatalogAndDetectedApplications",
            )}
            aria-label={t("ringAppRules.searchCatalogAndDetectedApplications")}
            value={search}
            data-testid="app-rules-search"
            onChange={(event) => setSearch(event.target.value)}
            // The list follows the typing; there is nothing more to start.
            onKeyDown={(event) => takeEnter(event)}
            className="h-9 w-full rounded-md border bg-background px-3 text-sm"
            autoFocus
          />
          <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto">
            {loading && (
              <li className="text-xs text-muted-foreground">
                {t("ringAppRules.searching",
                )}
              </li>
            )}
            {!loading &&
              options.map((option) => (
                <li key={`${option.source}|${option.packageId}`}>
                  <button
                    type="button"
                    data-testid={`app-option-${option.source}-${option.packageId}`}
                    disabled={exists(option.source, option.packageId)}
                    onClick={() => addRule(option)}
                    className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-muted disabled:opacity-50"
                  >
                    <span>{option.displayName}</span>
                    <span className="text-xs text-muted-foreground">
                      {option.vendor ?? option.packageId}
                    </span>
                    {option.source === "linux" && (
                      <span className="ml-auto text-[10px] uppercase text-muted-foreground">
                        {t("ringAppRules.linuxPackage")}
                      </span>
                    )}
                    {option.inCatalog && (
                      <span className="ml-auto text-[10px] uppercase text-muted-foreground">
                        {t("ringAppRules.catalog",
                        )}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            {!loading && loadError && (
              <li
                className="text-xs text-destructive"
                data-testid="app-rules-load-error"
              >
                {t("ringAppRules.couldnTLoadApplicationsYouCanStill",
                )}
              </li>
            )}
            {!loading && !loadError && options.length === 0 && (
              <li className="text-xs text-muted-foreground">
                {t("ringAppRules.noMatches",
                )}
              </li>
            )}
          </ul>
          <div className="mt-2 flex items-center gap-2 border-t pt-2">
            <select
              value={manualSource}
              aria-label={t("ringAppRules.manualRuleType")}
              data-testid="app-rules-manual-source"
              onChange={(event) => {
                setResult(null);
                setManualSource(event.target.value as ManualSource);
              }}
              className="h-8 rounded-md border bg-background px-2 text-xs"
            >
              <option value="third_party">
                {t("ringAppRules.appPackage")}
              </option>
              <option value="linux">{t("ringAppRules.linuxPackage")}</option>
            </select>
            <input
              type="text"
              placeholder={t("ringAppRules.orEnterAPackageIDManually",
              )}
              aria-label={t("ringAppRules.orEnterAPackageIDManually")}
              value={manualPackageId}
              data-testid="app-rules-manual-id"
              onChange={(event) => {
                setResult(null);
                setManualPackageId(event.target.value);
              }}
              onKeyDown={(event) => takeEnter(event, addManual)}
              className="h-8 flex-1 rounded-md border bg-background px-2 text-xs"
            />
            <button
              type="button"
              data-testid="app-rules-manual-add"
              disabled={!manualPackageId.trim()}
              // Application entries use 'third_party'; the evaluator matches third_party/custom as one bucket, so custom-source patches are still covered. 'linux' names an apt/dnf package (#9370).
              onClick={addManual}
              className="h-8 rounded-md border px-3 text-xs hover:bg-muted disabled:opacity-50"
            >
              {t("common:actions.add")}
            </button>
            <button
              type="button"
              onClick={() => {
                setResult(null);
                setPickerOpen(false);
                setSearch("");
              }}
              className="h-8 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              {t("common:actions.cancel")}
            </button>
          </div>
        </div>
      )}
      {/* In the page before its text comes, so that it is read out. */}
      <p
        role="status"
        className={result?.kind === "exists" ? "mt-1 text-xs text-destructive" : "sr-only"}
      >
        {result?.kind === "added" && t("ringAppRules.ruleAdded", { application: result.application })}
        {result?.kind === "exists" && t("ringAppRules.ruleExists", { application: result.application })}
      </p>
    </div>
  );
}
