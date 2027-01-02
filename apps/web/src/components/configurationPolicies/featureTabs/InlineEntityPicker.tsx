import { useState, useEffect, useId, useMemo, useRef } from "react";
import { Search, ChevronDown, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";
import { useFeatureDirty } from "./featureEditing";
import MspTradeNote from "./MspTradeNote";
import { usePickerRows, withParams } from "./usePickerRows";
import { useStoredName } from "./useStoredName";
import { useDebouncedSearch } from "../../billing/shared/usePagedBillingList";
import { EntityLink, type EntityKind } from "../../shared/EntityLink";
import { ErrorState, StateRegion } from "../../shared/states";
export type EntityOption = {
  id: string;
  name: string;
  extra?: string;
  /** Searched with the name, and not shown. */
  words?: string;
};
type InlineEntityPickerProps = {
  value: string;
  onChange: (id: string) => void;
  /** Where the picker reads its rows. Left out when the host has them already (`items`). */
  endpoint?: string;
  /** The rows, read by the host, which also says how much of the list they are. */
  items?: EntityOption[];
  /** With `items`: what the choice is called when they do not hold it. */
  unlistedLabel?: string;
  id?: string;
  testId?: string;
  disabled?: boolean;
  labelClassName?: string;
  /** Where one row is read by its id (`<itemEndpoint>/<id>`), to name a stored choice the list does not hold. */
  itemEndpoint?: string;
  /** The route takes `search`: the typed text goes there. Without it, every page is read and searched here. */
  serverSearch?: boolean;
  /**
   * That search tells upper from lower case: when it finds nothing, the other pages are read and searched
   * here without regard to case. Until then, and past the limit, the picker says how far it did that.
   */
  serverSearchMatchesCase?: boolean;
  /**
   * False for a row of the list that must not be offered. The server counts those too, so the picker then
   * says that there is more, and not how much.
   */
  usable?: (row: any) => boolean;
  /** The rows are records with a page: the choice then links to its own. */
  recordKind?: EntityKind;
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
  endpoint = "",
  items,
  unlistedLabel,
  id,
  testId,
  disabled = false,
  labelClassName = "text-xs font-medium text-muted-foreground",
  itemEndpoint,
  serverSearch = false,
  serverSearchMatchesCase = false,
  usable,
  label,
  recordKind,
  placeholder = i18n.t("policies:configurationPolicies.featureTabs.inlineEntityPicker.select"),
  transform = defaultTransform,
  compact = false,
}: InlineEntityPickerProps) {
  useTranslation("policies");
  const { markDirty } = useFeatureDirty();
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const ownId = useId();
  const labelId = `${ownId}-label`;
  const valueId = `${ownId}-value`;
  const transformRef = useRef(transform);
  transformRef.current = transform;
  const usableRef = useRef(usable);
  usableRef.current = usable;
  const toOptions = (rows: any[]) => transformRef.current(usableRef.current ? rows.filter(usableRef.current) : rows);
  // What was chosen here last, so that a row found by a search keeps its name after it.
  const [picked, setPicked] = useState<EntityOption | null>(null);

  const typed = search.trim();
  const settled = useDebouncedSearch(search);
  const [walk, setWalk] = useState(false);
  const base = usePickerRows(items ? null : endpoint, { all: open && walk, paused: !open, pageBy: "page" });
  const baseUnread = base.rows.length === 0 && !!base.error;
  // The server is asked only for what the rows that are here cannot answer.
  const askServer = open && !items && serverSearch && typed !== "" && !base.loading && (base.partial || baseUnread);
  const found = usePickerRows(
    askServer && settled ? withParams(endpoint, { search: settled }) : null,
    { all: false, paused: !open, pageBy: "page" },
  );
  const baseOptions = useMemo(() => items ?? toOptions(base.rows), [items, base.rows]);
  const foundOptions = useMemo(() => toOptions(found.rows), [found.rows]);

  const q = typed.toLowerCase();
  const matches = useMemo(
    () => baseOptions.filter((o) => [o.name, o.id, o.extra, o.words].some((text) => text?.toLowerCase().includes(q))),
    [baseOptions, q],
  );
  // Between the last key and the request, nothing is known about the text.
  const answered = askServer && settled === typed && !found.loading;
  const options = useMemo(() => {
    if (!answered) return matches;
    const here = new Set(matches.map((o) => o.id));
    return [...matches, ...foundOptions.filter((o) => !here.has(o.id))];
  }, [answered, matches, foundOptions]);
  // Both lists have the same order: which of the matches here the server counts as well is known once
  // its answer reaches as far as the rows that are here.
  const countKnown = !usable && (!askServer || !found.more || found.received >= base.received);
  /** Nothing that the server found can be chosen: the pages may hold the text in other letters. */
  const searchesPages =
    serverSearchMatchesCase && answered && !found.error && !found.more && foundOptions.length === 0;
  /** The list that "Show more", Retry and the count are about. */
  const list = askServer ? found : base;
  const loading = base.loading || (askServer && !answered);
  const failed =
    list.error && !loading ? list : askServer && answered && (baseUnread || (searchesPages && base.error)) ? base : null;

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
  const chosenName = selected?.name ?? (unlisted && stored.status === "known" ? stored.name : null);
  // A route without a search is read to its end once somebody opens the picker, not before: a tab
  // that only shows a stored choice asks for one page. Closing the picker stops the reading.
  const needsAll = !items && open && (!serverSearch || searchesPages);
  useEffect(() => {
    setWalk(needsAll);
  }, [needsAll]);

  // Rows are still missing that could change what is shown.
  const readingOn =
    list.readsOn ||
    (needsAll && !loading && !base.error && (base.reading || (base.more && !walk)));

  const rowsRef = useRef<HTMLDivElement>(null);
  // Set by "Show more": the row that takes focus once the answer is there, for the button may be gone.
  const focusRow = useRef<{ index: number; answers: number } | null>(null);
  useEffect(() => {
    const asked = focusRow.current;
    // An effect of the render before the press can run after it: nothing was answered yet.
    if (!asked || list.reading || list.answers === asked.answers) return;
    focusRow.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && !active.hasAttribute("data-picker-more")) return;
    const rows = rowsRef.current?.querySelectorAll<HTMLElement>("[data-picker-row]");
    const next = list.error
      ? ref.current?.querySelector<HTMLElement>('[data-testid="inline-entity-picker-error-retry"]')
      : (rows?.[asked.index] ?? rows?.[rows.length - 1]);
    next?.focus();
  }, [list.reading, list.answers, list.error, options]);

  const height = compact ? "h-8" : "h-9";
  const textSize = compact ? "text-xs" : "text-sm";
  function getButtonLabel(): string {
    if (selected) return selected.name;
    if (base.loading) return i18n.t("common:states.loading");
    if (!unlisted) return placeholder;
    if (items) return unlistedLabel ?? value;
    if (stored.status === "known") return stored.name;
    if (stored.status === "loading") return i18n.t("common:states.loading");
    if (!itemEndpoint && readingOn) return i18n.t("common:states.loading");
    if (!itemEndpoint && !base.error && base.more) {
      return i18n.t(
        "policies:configurationPolicies.featureTabs.storedChoice.notInFirst",
        { id: value.slice(0, 8), shown: base.held },
      );
    }
    return base.error || (itemEndpoint && !stored.missing)
      ? i18n.t(
          "policies:configurationPolicies.featureTabs.storedChoice.nameNotRead",
        )
      : i18n.t(
          "policies:configurationPolicies.featureTabs.storedChoice.notInList",
        );
  }
  function partialText(): string {
    if (!countKnown) {
      return i18n.t(
        "policies:configurationPolicies.featureTabs.inlineEntityPicker.notAllLoaded",
      );
    }
    if (list.moved) {
      return i18n.t(
        "policies:configurationPolicies.featureTabs.inlineEntityPicker.listMoved",
      );
    }
    // The matches that only the browser finds count on both sides.
    const extra = askServer ? options.length - found.rows.length : 0;
    const count = { shown: list.held + extra, total: (list.total ?? 0) + extra };
    if (!serverSearch) {
      return i18n.t(
        "policies:configurationPolicies.featureTabs.inlineEntityPicker.partial",
        count,
      );
    }
    return askServer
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
    <div
      ref={ref}
      className="relative"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        setOpen(false);
        buttonRef.current?.focus();
      }}
    >
      <span id={labelId} className={labelClassName}>
        {label}
      </span>
      <div className="mt-1 flex items-center gap-1">
        <button
          type="button"
          ref={buttonRef}
          id={id}
          data-print="keep"
          data-testid={testId}
          disabled={disabled}
          onClick={() => setOpen(!open)}
          aria-labelledby={`${labelId} ${valueId}`}
          aria-haspopup="listbox"
          aria-expanded={open}
          className={cn(
            "flex w-full items-center justify-between rounded-md border bg-background px-2",
            height,
            textSize,
            "focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60",
          )}
        >
          <span
            id={valueId}
            className={cn(
              "truncate",
              selected || unlisted ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {getButtonLabel()}
          </span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        </button>
        {value && !disabled && (
          <button
            type="button"
            aria-label={`${label}: ${i18n.t("common:actions.clear")}`}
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
      {recordKind && value && chosenName && (
        <div className="mt-1 text-xs" data-feature-dirty-ignore>
          <EntityLink
            kind={recordKind}
            id={value}
            tone="muted"
            name={i18n.t("policies:configurationPolicies.featureTabs.storedChoice.open", { name: chosenName })}
            testId="inline-entity-picker-open"
          />
        </div>
      )}
      <MspTradeNote />
      {open && (
        <div
          data-feature-dirty-ignore
          className="absolute z-50 mt-1 w-full rounded-md border bg-popover shadow-lg print:hidden"
        >
          <div className="flex items-center border-b px-2 py-1.5">
            <Search className="mr-1.5 h-3.5 w-3.5 text-muted-foreground" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              // Enter in the search must not send the form around the picker.
              onKeyDown={(e) => {
                if (e.key === "Enter") e.preventDefault();
              }}
              aria-label={i18n.t(
                "policies:configurationPolicies.featureTabs.inlineEntityPicker.search",
              )}
              placeholder={i18n.t(
                "policies:configurationPolicies.featureTabs.inlineEntityPicker.search",
              )}
              className="w-full bg-transparent text-sm outline-hidden placeholder:text-muted-foreground"
              autoFocus
            />
          </div>
          <StateRegion label={label} className="max-h-48 overflow-y-auto py-1">
            {!base.loading && <div ref={rowsRef}>{options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  data-picker-row=""
                  aria-pressed={option.id === value}
                  disabled={base.gone.has(option.id) || found.gone.has(option.id)}
                  onClick={() => {
                    markDirty();
                    setPicked(option);
                    onChange(option.id);
                    setOpen(false);
                    setSearch("");
                  }}
                  className={cn(
                    "flex w-full items-center justify-between px-2 py-1.5 text-left text-sm hover:bg-accent disabled:opacity-50",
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
            {failed?.error && (
              <div className="p-2">
                <ErrorState
                  size="sm"
                  testId="inline-entity-picker-error"
                  title={
                    failed.error.status
                      ? i18n.t(
                          "policies:configurationPolicies.featureTabs.inlineEntityPicker.failedToLoadHttp",
                          { status: failed.error.status },
                        )
                      : undefined
                  }
                  onRetry={failed.readMore}
                />
              </div>
            )}
            {!loading && !readingOn && !failed && options.length === 0 && !(usable && list.more) && (
              <div className="px-2 py-3 text-center text-xs text-muted-foreground">
                {typed === "" || (!askServer && baseOptions.length === 0)
                  ? i18n.t(
                      "policies:configurationPolicies.featureTabs.inlineEntityPicker.noneAvailable",
                    )
                  : i18n.t(
                      "policies:configurationPolicies.featureTabs.inlineEntityPicker.noMatches",
                    )}
              </div>
            )}
          </StateRegion>
          {/* The list is longer than what is read of it: only the server looked at the rest. */}
          {serverSearchMatchesCase && answered && !loading && !readingOn && !base.error && base.more && (
            <p data-testid="inline-entity-picker-case" className="border-t px-2 py-1.5 text-xs text-muted-foreground">
              {usable
                ? i18n.t("policies:configurationPolicies.featureTabs.inlineEntityPicker.caseNotLoaded")
                : i18n.t("policies:configurationPolicies.featureTabs.inlineEntityPicker.caseAfterFirst", {
                    shown: formatNumber(base.held),
                    total: formatNumber(base.total ?? 0),
                  })}
            </p>
          )}
          {!loading && !readingOn && !(askServer && baseUnread) && list.partial && (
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
                    focusRow.current = { index: options.length, answers: list.answers };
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
