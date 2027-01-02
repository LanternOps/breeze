import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, History } from "lucide-react";
import { formatDateTime as formatUserDateTime } from "@/lib/dateTimeFormat";
import { useRecordFetch } from "@/hooks/useRecordOrg";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import "../../lib/i18n";
import { useStableT } from '@/lib/i18n/useStableT';
import { HistoryTable, type HistoryColumn } from '@/components/shared/history/HistoryTable';
import { MissingValue } from '@/components/shared/states/MissingValue';
import { useTabFilters } from './useTabFilters';

type ChangeItem = {
  id: string;
  deviceId: string;
  hostname: string | null;
  timestamp: string;
  changeType: string;
  changeAction: string;
  subject: string;
  // jsonb columns: usually an object of changed fields, but can be an array or
  // scalar. Kept as `unknown` — formatValue handles every shape.
  beforeValue: unknown;
  afterValue: unknown;
  details: unknown;
};

type ChangesResponse = {
  changes: ChangeItem[];
  total: number;
  showing: number;
  hasMore: boolean;
  nextCursor: string | null;
};

type DeviceChangeHistoryTabProps = {
  deviceId: string;
};

const CHANGE_TYPES = [
  "software",
  "service",
  "startup",
  "network",
  "scheduled_task",
  "user_account",
  "hardware",
  "os_version",
] as const;
const CHANGE_ACTIONS = ["added", "removed", "modified", "updated"] as const;
const PAGE_LIMIT = 100;

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatUserDateTime(date, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// Literal-key label lookups (not dynamic t()) so the keyUsage guard can verify
// every enum label statically. Unknown values fall back to the raw enum string.
function typeLabel(t: (key: string) => string, value: string): string {
  switch (value) {
    case "software":
      return t("deviceChangeHistoryTab.type_software");
    case "service":
      return t("deviceChangeHistoryTab.type_service");
    case "startup":
      return t("deviceChangeHistoryTab.type_startup");
    case "network":
      return t("deviceChangeHistoryTab.type_network");
    case "scheduled_task":
      return t("deviceChangeHistoryTab.type_scheduled_task");
    case "user_account":
      return t("deviceChangeHistoryTab.type_user_account");
    case "hardware":
      return t("deviceChangeHistoryTab.type_hardware");
    case "os_version":
      return t("deviceChangeHistoryTab.type_os_version");
    default:
      return value;
  }
}

function actionLabel(t: (key: string) => string, value: string): string {
  switch (value) {
    case "added":
      return t("deviceChangeHistoryTab.action_added");
    case "removed":
      return t("deviceChangeHistoryTab.action_removed");
    case "modified":
      return t("deviceChangeHistoryTab.action_modified");
    case "updated":
      return t("deviceChangeHistoryTab.action_updated");
    default:
      return value;
  }
}

function badgeClassForType(value: string): string {
  switch (value) {
    case "software":
      return "bg-blue-500/10 text-blue-600";
    case "service":
      return "bg-violet-500/10 text-violet-600";
    case "startup":
      return "bg-amber-500/10 text-amber-700";
    case "network":
      return "bg-cyan-500/10 text-cyan-600";
    case "scheduled_task":
      return "bg-indigo-500/10 text-indigo-600";
    case "user_account":
      return "bg-emerald-500/10 text-emerald-600";
    case "hardware":
      return "bg-orange-500/10 text-orange-600";
    case "os_version":
      return "bg-sky-500/10 text-sky-600";
    default:
      return "bg-muted text-muted-foreground";
  }
}

function badgeClassForAction(value: string): string {
  switch (value) {
    case "added":
      return "bg-emerald-500/10 text-emerald-600";
    case "removed":
      return "bg-red-500/10 text-red-600";
    case "modified":
    case "updated":
      return "bg-amber-500/10 text-amber-700";
    default:
      return "bg-muted text-muted-foreground";
  }
}

// The fields of a before/after value, as the agent names them
// (agent/internal/collectors/change_tracker.go). One it adds later keeps its own name.
function fieldLabel(t: TFunction<"devices">, field: string): string {
  switch (field) {
    case "name":
      return t("deviceChangeHistoryTab.fieldName");
    case "version":
      return t("deviceChangeHistoryTab.fieldVersion");
    case "vendor":
      return t("deviceChangeHistoryTab.fieldVendor");
    case "installLocation":
      return t("deviceChangeHistoryTab.fieldInstallLocation");
    case "state":
      return t("deviceChangeHistoryTab.fieldState");
    case "startupType":
      return t("deviceChangeHistoryTab.fieldStartupType");
    case "account":
      return t("deviceChangeHistoryTab.fieldAccount");
    case "type":
      return t("deviceChangeHistoryTab.fieldType");
    case "path":
      return t("deviceChangeHistoryTab.fieldPath");
    case "enabled":
      return t("deviceChangeHistoryTab.fieldEnabled");
    case "ipAddress":
      return t("deviceChangeHistoryTab.fieldIpAddress");
    case "macAddress":
      return t("deviceChangeHistoryTab.fieldMacAddress");
    case "ipType":
      return t("deviceChangeHistoryTab.fieldIpType");
    case "isPrimary":
      return t("deviceChangeHistoryTab.fieldIsPrimary");
    case "status":
      return t("deviceChangeHistoryTab.fieldStatus");
    case "schedule":
      return t("deviceChangeHistoryTab.fieldSchedule");
    case "command":
      return t("deviceChangeHistoryTab.fieldCommand");
    case "fullName":
      return t("deviceChangeHistoryTab.fieldFullName");
    case "disabled":
      return t("deviceChangeHistoryTab.fieldDisabled");
    case "locked":
      return t("deviceChangeHistoryTab.fieldLocked");
    case "model":
      return t("deviceChangeHistoryTab.fieldModel");
    case "cores":
      return t("deviceChangeHistoryTab.fieldCores");
    case "build":
      return t("deviceChangeHistoryTab.fieldBuild");
    default:
      return field;
  }
}

function formatScalar(t: TFunction<"devices">, value: unknown): string {
  if (typeof value === "boolean") {
    return value ? t("common:labels.yes") : t("common:labels.no");
  }
  return value !== null && typeof value === "object"
    ? JSON.stringify(value)
    : String(value);
}

// Renders a single before/after value. Objects become compact `key: val` pairs;
// scalars stringify directly. A single-key `{ value: … }` wrapper (how the agent
// emits Memory/Storage/BIOS/etc.) renders as just the value — no `value:` prefix —
// so a Memory record reads `4 GB → 8 GB`.
function formatValue(t: TFunction<"devices">, value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 1 && entries[0][0] === "value") {
      return formatScalar(t, entries[0][1]);
    }
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([key, val]) =>
        t("deviceChangeHistoryTab.fieldPair", {
          field: fieldLabel(t, key),
          value: formatScalar(t, val),
        }),
      )
      .join(", ");
  }
  return formatScalar(t, value);
}

// A null `before` with an `after` reads as an add; a null `after` reads as a
// removal; both present render as `old → new`. The agent sends a removed service
// without values: its kind and name then stand for what went away.
function ChangeCell({ item }: { item: ChangeItem }) {
  const { t } = useTranslation("devices");
  const { beforeValue: before, afterValue: after } = item;
  const hasBefore = before !== null && before !== undefined;
  const hasAfter = after !== null && after !== undefined;
  if (!hasBefore && !hasAfter) {
    if (item.changeAction === "removed" && item.subject) {
      return (
        <span className="text-red-600 line-through">
          {t("deviceChangeHistoryTab.fieldPair", {
            field: typeLabel(t, item.changeType),
            value: item.subject,
          })}
        </span>
      );
    }
    return <MissingValue reason="notReported" />;
  }
  if (!hasBefore) {
    return (
      <span className="text-emerald-600">+ {formatValue(t, after)}</span>
    );
  }
  if (!hasAfter) {
    return (
      <span className="text-red-600 line-through">{formatValue(t, before)}</span>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 max-sm:justify-end">
      <span className="text-muted-foreground line-through">
        {formatValue(t, before)}
      </span>
      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="text-foreground">{formatValue(t, after)}</span>
    </span>
  );
}

export default function DeviceChangeHistoryTab({
  deviceId,
}: DeviceChangeHistoryTabProps) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation("devices");
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [items, setItems] = useState<ChangeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string>();
  const [loadMoreError, setLoadMoreError] = useState<string>();
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);

  const [filters, setFilters] = useTabFilters("change-history", { changeType: "", changeAction: "" });
  const typeFilter = CHANGE_TYPES.find((value) => value === filters.changeType) ?? "";
  const actionFilter = CHANGE_ACTIONS.find((value) => value === filters.changeAction) ?? "";

  // Monotonic request id. Every fetch captures the current value; a fresh
  // page-1 load (filter change / retry) bumps it so a late append response —
  // e.g. the user clicked "Load more" then changed a filter — can detect it is
  // stale and bail before clobbering the new filter's rows/cursor.
  const requestIdRef = useRef(0);

  // Keyset pagination: `append` distinguishes a "Load more" (keep existing rows,
  // add the next page) from a fresh page-1 load (replace rows). A filter change
  // reruns the effect below via the fetchPage identity and always loads page 1.
  const fetchPage = useCallback(
    async (cursor: string | null, append: boolean) => {
      // A page-1 load supersedes any in-flight append; bump the generation so
      // the older append recognizes itself as stale below. An append keeps the
      // current generation (it must not invalidate itself).
      if (!append) {
        requestIdRef.current += 1;
      }
      const requestId = requestIdRef.current;

      if (append) {
        setLoadingMore(true);
        setLoadMoreError(undefined);
      } else {
        setLoading(true);
        setError(undefined);
        // Drop any inline "Load more" error from a prior page so it doesn't
        // linger above a new page that also has hasMore.
        setLoadMoreError(undefined);
      }
      try {
        const params = new URLSearchParams({
          deviceId,
          limit: String(PAGE_LIMIT),
        });
        if (typeFilter) params.set("changeType", typeFilter);
        if (actionFilter) params.set("changeAction", actionFilter);
        if (cursor) params.set("cursor", cursor);

        const response = await fetchWithAuth(`/changes?${params.toString()}`);
        // Drop a response that a newer page-1 load has superseded.
        if (requestId !== requestIdRef.current) return;
        if (!response.ok) {
          // A failed "Load more" must not wipe already-loaded rows: surface an
          // inline, non-destructive message instead of the full error card.
          if (append) {
            setLoadMoreError(
              stableT("deviceChangeHistoryTab.loadMoreError", {
                status: response.status,
              }),
            );
          } else {
            setError(
              stableT("deviceChangeHistoryTab.loadError", { status: response.status }),
            );
          }
          return;
        }
        const json = (await response.json()) as ChangesResponse;
        if (requestId !== requestIdRef.current) return;
        const changes = Array.isArray(json.changes) ? json.changes : [];
        setItems((prev) => (append ? [...prev, ...changes] : changes));
        setHasMore(Boolean(json.hasMore));
        setNextCursor(json.nextCursor ?? null);
      } catch (err) {
        if (requestId !== requestIdRef.current) return;
        const message =
          err instanceof Error
            ? err.message
            : stableT("deviceChangeHistoryTab.loadError", { status: 0 });
        if (append) {
          setLoadMoreError(message);
        } else {
          setError(message);
        }
      } finally {
        // Always clear the append spinner (harmless; the button is re-derived
        // from hasMore). Only clear the page-1 spinner if this load is still
        // current, so a superseded page-1 can't unhide a newer one's spinner.
        if (append) {
          setLoadingMore(false);
        } else if (requestId === requestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [deviceId, typeFilter, actionFilter, stableT],
  );

  useEffect(() => {
    // Reset rows + drop the cursor on every filter change, then load page 1.
    setItems([]);
    setNextCursor(null);
    setHasMore(false);
    fetchPage(null, false);
  }, [fetchPage]);

  const hasFilters = Boolean(typeFilter || actionFilter);
  const columns: HistoryColumn<ChangeItem>[] = [
    {
      id: "when",
      label: t("deviceChangeHistoryTab.colWhen"),
      fixedOrder: "desc",
      card: "subtitle",
      cell: (item) => (
        <span className="whitespace-nowrap text-muted-foreground">
          {item.timestamp ? formatDateTime(item.timestamp) : <MissingValue reason="notReported" />}
        </span>
      ),
    },
    {
      id: "type",
      label: t("deviceChangeHistoryTab.colType"),
      cell: (item) => (
        <span
          className={`inline-flex rounded px-1.5 py-0.5 text-xs font-medium ${badgeClassForType(item.changeType)}`}
        >
          {typeLabel(t, item.changeType)}
        </span>
      ),
    },
    {
      id: "action",
      label: t("deviceChangeHistoryTab.colAction"),
      cell: (item) => (
        <span
          className={`inline-flex rounded px-1.5 py-0.5 text-xs font-medium ${badgeClassForAction(item.changeAction)}`}
        >
          {actionLabel(t, item.changeAction)}
        </span>
      ),
    },
    {
      id: "subject",
      label: t("deviceChangeHistoryTab.colSubject"),
      card: "title",
      cell: (item) =>
        item.subject ? (
          <span className="font-medium">{item.subject}</span>
        ) : (
          <MissingValue reason="notReported" />
        ),
    },
    {
      id: "change",
      label: t("deviceChangeHistoryTab.colChange"),
      cell: (item) => (
        <span className="text-xs">
          <ChangeCell item={item} />
        </span>
      ),
    },
  ];

  if (loading) {
    return (
      <div
        data-testid="change-history-loading"
        className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs"
      >
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-3 text-sm text-muted-foreground">
            {t("deviceChangeHistoryTab.loading")}
          </p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div
        data-testid="change-history-error"
        className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center"
      >
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={() => fetchPage(null, false)}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t("deviceChangeHistoryTab.retry")}
        </button>
      </div>
    );
  }

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs max-md:p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-lg font-semibold">
            {t("deviceChangeHistoryTab.title")}
          </h3>
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {items.length}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <select
            data-testid="change-history-type-filter"
            aria-label={t("deviceChangeHistoryTab.colType")}
            value={typeFilter}
            onChange={(event) => setFilters({ changeType: event.target.value })}
            className="rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20"
          >
            <option value="">{t("deviceChangeHistoryTab.allTypes")}</option>
            {CHANGE_TYPES.map((value) => (
              <option key={value} value={value}>
                {typeLabel(t, value)}
              </option>
            ))}
          </select>

          <select
            data-testid="change-history-action-filter"
            aria-label={t("deviceChangeHistoryTab.colAction")}
            value={actionFilter}
            onChange={(event) => setFilters({ changeAction: event.target.value })}
            className="rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20"
          >
            <option value="">{t("deviceChangeHistoryTab.allActions")}</option>
            {CHANGE_ACTIONS.map((value) => (
              <option key={value} value={value}>
                {actionLabel(t, value)}
              </option>
            ))}
          </select>
        </div>
      </div>

      <HistoryTable
        label={t("deviceChangeHistoryTab.title")}
        columns={columns}
        rows={items}
        getRowId={(item) => item.id}
        total={hasMore ? null : items.length}
        empty={
          <p
            data-testid="change-history-empty"
            className="px-4 py-6 text-center text-sm text-muted-foreground"
          >
            {hasFilters
              ? t("deviceChangeHistoryTab.emptyFiltered")
              : t("deviceChangeHistoryTab.empty")}
          </p>
        }
        scrollBox="tall"
        className="mt-4 overflow-hidden rounded-md sm:border"
        testId="change-history"
      />

      {hasMore && (
        <div className="mt-4 flex flex-col items-center gap-2">
          {loadMoreError && (
            <p
              data-testid="change-history-load-more-error"
              className="text-sm text-destructive"
            >
              {loadMoreError}
            </p>
          )}
          <button
            type="button"
            data-testid="change-history-load-more"
            onClick={() => fetchPage(nextCursor, true)}
            disabled={loadingMore}
            className="rounded-md border px-4 py-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("deviceChangeHistoryTab.loadMore")}
          </button>
        </div>
      )}
    </div>
  );
}
