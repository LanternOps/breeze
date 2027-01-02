import { useState, useMemo, useEffect } from "react";
import { X, Search, FileCode, Loader2 } from "lucide-react";
import { cn, friendlyFetchError } from "@/lib/utils";
import { Dialog } from "@/components/shared/Dialog";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { useFeatureDirty } from "./featureEditing";
import { fetchAllScripts } from '@/lib/scriptsFetch';
import { HttpError } from '@/lib/httpError';
export type ScriptLanguage = "powershell" | "bash" | "python" | "cmd";
export type OSType = "windows" | "macos" | "linux";
export type SelectedScript = {
  id: string;
  name: string;
  language: ScriptLanguage;
  osTypes: OSType[];
};
type ScriptRow = SelectedScript & {
  description?: string;
  category: string;
};
type RemediationScriptPickerProps = {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (script: SelectedScript) => void;
  osFilter?: OSType[];
};
const languageConfig: Record<
  ScriptLanguage,
  {
    color: string;
    icon: string;
  }
> = {
  powershell: {
    color: "bg-blue-500/20 text-blue-700",
    icon: "PS",
  },
  bash: {
    color: "bg-green-500/20 text-green-700",
    icon: "$",
  },
  python: {
    color: "bg-yellow-500/20 text-yellow-700",
    icon: "Py",
  },
  cmd: {
    color: "bg-gray-500/20 text-gray-700",
    icon: ">",
  },
};
export default function RemediationScriptPicker({
  isOpen,
  onClose,
  onSelect,
  osFilter,
}: RemediationScriptPickerProps) {
  useTranslation("policies");
  const { markDirty } = useFeatureDirty();
  const [scripts, setScripts] = useState<ScriptRow[]>([]);
  const [loading, setLoading] = useState(true);
  // How many were read, when there are more than the walk goes through.
  const [readOnlyFirst, setReadOnlyFirst] = useState<number | null>(null);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>();
  const error = failure === undefined ? undefined : friendlyFetchError(failure, i18n.t("policies:configurationPolicies.featureTabs.remediationScriptPicker.failedToFetchScripts"));
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  useEffect(() => {
    if (isOpen) {
      setQuery("");
      setCategoryFilter("all");
      fetchScripts();
    }
  }, [isOpen]);
  async function fetchScripts() {
    try {
      setLoading(true);
      setError(undefined);
      // #3301 — walk every page; a remediation script past the first 50 could
      // not be selected at all.
      setReadOnlyFirst(null);
      const { data: scriptList } = await fetchAllScripts({
        onTruncated: ({ actualCount }) => setReadOnlyFirst(actualCount),
      });
      const transformedScripts: ScriptRow[] = scriptList.map(
        (s: Record<string, unknown>) => ({
          id: s.id as string,
          name: (s.name ?? i18n.t("policies:configurationPolicies.featureTabs.automationTab.unnamedScript")) as string,
          description: s.description as string | undefined,
          language: (s.language ?? "bash") as ScriptLanguage,
          category: (s.category ?? i18n.t("policies:configurationPolicies.featureTabs.automationTab.general")) as string,
          osTypes: (s.osTypes ?? s.os_types ?? ["macos", "linux"]) as OSType[],
        }),
      );
      setScripts(transformedScripts);
    } catch (err) {
      // fetchAllScripts throws the failed Response, not an Error.
      setError(err instanceof Response ? new HttpError(err.status, err.statusText) : err);
    } finally {
      setLoading(false);
    }
  }
  const categories = useMemo(() => {
    const cats = new Set(scripts.map((s) => s.category));
    return Array.from(cats).sort();
  }, [scripts]);
  const filteredScripts = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return scripts.filter((script) => {
      const matchesQuery =
        normalizedQuery.length === 0
          ? true
          : script.name.toLowerCase().includes(normalizedQuery) ||
            (script.description?.toLowerCase().includes(normalizedQuery) ??
              false);
      const matchesCategory =
        categoryFilter === "all" ? true : script.category === categoryFilter;
      const matchesOs =
        !osFilter || osFilter.some((os) => script.osTypes.includes(os));
      return matchesQuery && matchesCategory && matchesOs;
    });
  }, [scripts, query, categoryFilter, osFilter]);
  const handleSelect = (script: ScriptRow) => {
    markDirty();
    onSelect({
      id: script.id,
      name: script.name,
      language: script.language,
      osTypes: script.osTypes,
    });
    onClose();
  };
  return (
    <Dialog
      open={isOpen}
      onClose={onClose}
      title={i18n.t("policies:configurationPolicies.featureTabs.remediationScriptPicker.selectRemediationScript")}
      labelledBy="remediation-script-picker-title"
      maxWidth="2xl"
      className="flex max-h-[80vh] flex-col overflow-hidden"
    >
        {/* Header */}
        <div className="flex items-center justify-between border-b px-6 py-4">
          <div>
            <h2 id="remediation-script-picker-title" className="text-lg font-semibold">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.remediationScriptPicker.selectRemediationScript",
              )}
            </h2>
            <p className="text-sm text-muted-foreground">
              {i18n.t(
                "policies:configurationPolicies.featureTabs.remediationScriptPicker.chooseAScriptToRunWhenThis",
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={i18n.t("common:actions.close")}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Filters */}
        <div className="border-b px-6 py-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                placeholder={i18n.t(
                  "policies:configurationPolicies.featureTabs.remediationScriptPicker.searchScripts",
                )}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-9 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            </div>
            {categories.length > 0 && (
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="all">
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.remediationScriptPicker.allCategories",
                  )}
                </option>
                {categories.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-4">
          {loading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : error ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
              {error}
            </div>
          ) : filteredScripts.length === 0 ? (
            <div className="py-12 text-center text-sm text-muted-foreground">
              {scripts.length === 0
                ? i18n.t(
                    "policies:configurationPolicies.featureTabs.remediationScriptPicker.noScriptsAvailable",
                  )
                : i18n.t(
                    "policies:configurationPolicies.featureTabs.remediationScriptPicker.noScriptsMatchYourSearch",
                  )}
            </div>
          ) : (
            <div className="space-y-2">
              {filteredScripts.map((script) => (
                <button
                  key={script.id}
                  type="button"
                  onClick={() => handleSelect(script)}
                  className="flex w-full items-start gap-3 rounded-lg border p-4 text-left transition hover:bg-muted/50"
                >
                  <div
                    className={cn(
                      "flex h-8 w-8 shrink-0 items-center justify-center rounded text-xs font-bold",
                      languageConfig[script.language].color,
                    )}
                  >
                    {languageConfig[script.language].icon}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="font-medium">{script.name}</p>
                    {script.description && (
                      <p className="mt-0.5 text-sm text-muted-foreground line-clamp-2">
                        {script.description}
                      </p>
                    )}
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5">
                        {script.category}
                      </span>
                      <span>{script.osTypes.join(", ")}</span>
                    </div>
                  </div>
                  <FileCode className="h-4 w-4 shrink-0 text-muted-foreground" />
                </button>
              ))}
            </div>
          )}
        </div>

        {readOnlyFirst !== null && (
          <p
            data-testid="remediation-script-picker-partial"
            className="border-t px-6 py-2 text-xs text-muted-foreground"
          >
            {i18n.t(
              "policies:configurationPolicies.featureTabs.remediationScriptPicker.partial",
              { shown: readOnlyFirst },
            )}
          </p>
        )}

        {/* Footer */}
        <div className="flex items-center justify-between border-t px-6 py-4">
          <p className="text-sm text-muted-foreground">
            {i18n.t(
              "policies:configurationPolicies.featureTabs.remediationScriptPicker.scriptsAvailable",
              { count: filteredScripts.length },
            )}
          </p>
          <button
            type="button"
            onClick={onClose}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
          >
            {i18n.t("common:actions.cancel")}
          </button>
        </div>
    </Dialog>
  );
}
