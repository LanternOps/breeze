import { useState, useEffect, useMemo, useRef } from "react";
import { Search, ChevronDown, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { useFeatureDirty } from "./featureEditing";
import MspTradeNote from "./MspTradeNote";
import { usePickerRows, withParams } from "./usePickerRows";
import { useStoredName } from "./useStoredName";
import { useDebouncedSearch } from "../../billing/shared/usePagedBillingList";
import { ErrorState, StateRegion } from "../../shared/states";
type EntityOption = {
  id: string;
  name: string;
  extra?: string;
};
type InlineEntityPickerProps = {
  value: string;
  onChange: (id: string) => void;
  endpoint: string;
  /** Where one row is read by its id (`<itemEndpoint>/<id>`), to name a stored choice the list does not hold. */
  itemEndpoint?: string;
  /** The route takes `search`: the typed text goes there. Without it, every page is read and searched here. */
  serverSearch?: boolean;
  label: string;
  placeholder?: string;
  /** Transform raw API response items into EntityOption[] */
  transform?: (items: any[]) => EntityOption[];
  /** Compact mode for inline-in-card usage */
  compact?: boolean;
};
const defaultTransform = (items: any[]): EntityOption[] =>
  items.map((item) => ({
    id: item.id,
    name: item.name || item.hostname || item.id,
    extra: item.description || item.type,
  }));
export default function InlineEntityPicker({
  value,
  onChange,
  endpoint,
  itemEndpoint,
  serverSearch = false,
  label,
  placeholder = "Select...",
  transform = defaultTransform,
  compact = false,
}: InlineEntityPickerProps) {
  useTranslation("policies");
  const { markDirty } = useFeatureDirty();
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const transformRef = useRef(transform);
  transformRef.current = transform;
  // What was chosen here last, so that a row found by a search keeps its name after it.
  const [picked, setPicked] = useState<EntityOption | null>(null);

  const typed = search.trim();
  const settled = useDebouncedSearch(search);
  const searchUrl =
    serverSearch && typed && settled ? withParams(endpoint, { search: settled }) : null;
  const [walk, setWalk] = useState(false);
  const base = usePickerRows(endpoint, { all: !serverSearch && walk, pageBy: "page" });
  const found = usePickerRows(searchUrl, { all: false, pageBy: "page" });
  const baseOptions = useMemo(() => transformRef.current(base.rows), [base.rows]);
  const foundOptions = useMemo(() => transformRef.current(found.rows), [found.rows]);

  const searching = serverSearch && typed !== "";
  const list = searching ? found : base;
  const options = searching ? foundOptions : baseOptions;
  // Between the last key and the request, nothing is known about the text.
  const loading = list.loading || (searching && (searchUrl === null || settled !== typed));

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node))
        setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);
  const selected =
    baseOptions.find((o) => o.id === value) ?? (picked?.id === value ? picked : undefined);
  const unlisted = !base.loading && !!value && !selected;
  const stored = useStoredName(unlisted ? itemEndpoint : undefined, value);
  // A route without a search is read to its end once it is needed: to search it, or to name a stored
  // choice that it alone can name.
  const needsAll = !serverSearch && (open || (unlisted && !itemEndpoint));
  useEffect(() => {
    if (needsAll) setWalk(true);
  }, [needsAll]);

  const q = typed.toLowerCase();
  // The server's answer to a search is shown as it is.
  const filtered = serverSearch
    ? options
    : options.filter((o) => [o.name, o.id, o.extra].some((text) => text?.toLowerCase().includes(q)));
  // Rows are still missing that could change what is shown.
  const readingOn = !serverSearch && (base.reading || (base.more && !walk));

  const rowsRef = useRef<HTMLDivElement>(null);
  // Set by "Show more": the row that takes focus once it is there, for the button may be gone.
  const focusRow = useRef<number | null>(null);
  useEffect(() => {
    const index = focusRow.current;
    if (index === null || list.reading) return;
    focusRow.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && !active.hasAttribute("data-picker-more")) return;
    const next = list.error
      ? ref.current?.querySelector<HTMLElement>('[data-testid="inline-entity-picker-error-retry"]')
      : rowsRef.current?.querySelectorAll<HTMLElement>("[data-picker-row]")[index];
    next?.focus();
  }, [list.reading, list.error, options]);

  const height = compact ? "h-8" : "h-9";
  const textSize = compact ? "text-xs" : "text-sm";
  function getButtonLabel(): string {
    if (selected) return selected.name;
    if (base.loading) return i18n.t("common:states.loading");
    if (!unlisted) return placeholder;
    if (stored.status === "known") return stored.name;
    if (stored.status === "loading") return i18n.t("common:states.loading");
    if (!itemEndpoint && readingOn) return i18n.t("common:states.loading");
    return base.error || (itemEndpoint && !stored.missing)
      ? i18n.t(
          "policies:configurationPolicies.featureTabs.storedChoice.nameNotRead",
        )
      : i18n.t(
          "policies:configurationPolicies.featureTabs.storedChoice.notInList",
        );
  }
  function partialText(): string {
    const count = { shown: list.rows.length, total: list.total };
    if (!serverSearch) {
      return i18n.t(
        "policies:configurationPolicies.featureTabs.inlineEntityPicker.partial",
        count,
      );
    }
    return searching
      ? i18n.t(
          "policies:configurationPolicies.featureTabs.inlineEntityPicker.shownOfMatches",
          count,
        )
      : i18n.t(
          "policies:configurationPolicies.featureTabs.inlineEntityPicker.shownOfAll",
          count,
        );
  }
  return (
    <div ref={ref} className="relative">
      <label className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      <div className="mt-1 flex items-center gap-1">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-haspopup="listbox"
          aria-expanded={open}
          className={cn(
            "flex w-full items-center justify-between rounded-md border bg-background px-2",
            height,
            textSize,
            "focus:outline-hidden focus:ring-2 focus:ring-ring",
          )}
        >
          <span
            className={cn(
              "truncate",
              selected || unlisted ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {getButtonLabel()}
          </span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        </button>
        {value && (
          <button
            type="button"
            onClick={() => {
              markDirty();
              onChange("");
            }}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      <MspTradeNote />
      {open && (
        <div
          data-feature-dirty-ignore
          className="absolute z-50 mt-1 w-full rounded-md border bg-popover shadow-lg"
        >
          <div className="flex items-center border-b px-2 py-1.5">
            <Search className="mr-1.5 h-3.5 w-3.5 text-muted-foreground" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={i18n.t(
                "policies:configurationPolicies.featureTabs.inlineEntityPicker.search",
              )}
              className="w-full bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
              autoFocus
            />
          </div>
          <StateRegion label={label} className="max-h-48 overflow-y-auto py-1">
            {!loading && <div ref={rowsRef}>{filtered.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  data-picker-row=""
                  onClick={() => {
                    markDirty();
                    setPicked(option);
                    onChange(option.id);
                    setOpen(false);
                    setSearch("");
                  }}
                  className={cn(
                    "flex w-full items-center justify-between px-2 py-1.5 text-left text-sm hover:bg-accent",
                    option.id === value && "bg-accent",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">
                      {option.name}
                    </div>
                    {option.extra && (
                      <div className="truncate text-xs text-muted-foreground">
                        {option.extra}
                      </div>
                    )}
                  </div>
                  <span className="ml-2 shrink-0 font-mono text-[10px] text-muted-foreground">
                    {option.id.slice(0, 8)}
                  </span>
                </button>
              ))}</div>}
            {(loading || readingOn) && (
              <div role="status" data-state-loading="" className="flex items-center justify-center py-3">
                <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
                <span className="sr-only">{i18n.t("common:states.loading")}</span>
              </div>
            )}
            {!loading && list.error && (
              <div className="p-2">
                <ErrorState
                  size="sm"
                  testId="inline-entity-picker-error"
                  title={
                    list.error.status
                      ? i18n.t(
                          "policies:configurationPolicies.featureTabs.inlineEntityPicker.failedToLoadHttp",
                          { status: list.error.status },
                        )
                      : undefined
                  }
                  onRetry={list.readMore}
                />
              </div>
            )}
            {!loading && !readingOn && !list.error && filtered.length === 0 && (
              <div className="px-2 py-3 text-center text-xs text-muted-foreground">
                {typed === "" || (!serverSearch && options.length === 0)
                  ? i18n.t(
                      "policies:configurationPolicies.featureTabs.inlineEntityPicker.noneAvailable",
                    )
                  : i18n.t(
                      "policies:configurationPolicies.featureTabs.inlineEntityPicker.noMatches",
                    )}
              </div>
            )}
          </StateRegion>
          {!loading && !readingOn && list.partial && (
            <div className="flex items-center justify-between gap-2 border-t px-2 py-1.5 text-xs text-muted-foreground">
              <p data-testid="inline-entity-picker-partial">{partialText()}</p>
              {serverSearch && list.more && !list.error && (
                <button
                  type="button"
                  data-testid="inline-entity-picker-more"
                  data-picker-more=""
                  // Not `disabled`, which would drop focus.
                  aria-disabled={list.reading || undefined}
                  onClick={() => {
                    if (list.reading) return;
                    focusRow.current = options.length;
                    list.readMore();
                  }}
                  className="shrink-0 rounded-md border bg-background px-2 py-1 font-medium text-foreground hover:bg-muted aria-disabled:opacity-50"
                >
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.inlineEntityPicker.showMore",
                  )}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
