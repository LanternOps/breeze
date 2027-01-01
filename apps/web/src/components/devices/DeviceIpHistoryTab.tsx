import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Clock3,
  Network,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { formatDateTime as formatUserDateTime } from "@/lib/dateTimeFormat";
import { fetchWithAuth } from "../../stores/auth";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useStableT } from "@/lib/i18n/useStableT";
import "../../lib/i18n";
import { HistoryTable, type HistoryColumn } from '@/components/history/HistoryTable';
import { MissingValue } from '@/components/shared/states/MissingValue';

type IPAssignmentType = "dhcp" | "static" | "vpn" | "link-local" | "unknown";
type IPType = "ipv4" | "ipv6";

type DeviceIpHistoryEntry = {
  id?: string;
  interfaceName?: string;
  ipAddress?: string;
  ipType?: IPType;
  assignmentType?: IPAssignmentType;
  macAddress?: string | null;
  subnetMask?: string | null;
  gateway?: string | null;
  dnsServers?: string[] | null;
  firstSeen?: string | null;
  lastSeen?: string | null;
  isActive?: boolean;
  deactivatedAt?: string | null;
};

type DeviceIpHistoryResponse = {
  deviceId?: string;
  count?: number;
  data?: DeviceIpHistoryEntry[];
};

type DeviceIpHistoryTabProps = {
  deviceId: string;
};

const ASSIGNMENT_TYPES: Array<"all" | IPAssignmentType> = [
  "all",
  "dhcp",
  "static",
  "vpn",
  "link-local",
  "unknown",
];
const PAGE_SIZE = 25;
const MAX_FETCH_LIMIT = 500;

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

function formatAssignment(value: string | undefined, t: TFunction): string {
  if (value === "dhcp") return "DHCP";
  if (value === "vpn") return "VPN";
  const word = value === "link-local" || value === "static" ? value : "unknown";
  return t(/* i18n-dynamic */ `recordWords.ipAssignment.${word}`);
}

function badgeClassForAssignment(value?: string): string {
  switch (value) {
    case "dhcp":
      return "bg-blue-500/10 text-blue-600";
    case "static":
      return "bg-emerald-500/10 text-emerald-600";
    case "vpn":
      return "bg-violet-500/10 text-violet-600";
    case "link-local":
      return "bg-amber-500/10 text-amber-700";
    default:
      return "bg-muted text-muted-foreground";
  }
}

export default function DeviceIpHistoryTab({
  deviceId,
}: DeviceIpHistoryTabProps) {
  const { t } = useTranslation("devices");
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [entries, setEntries] = useState<DeviceIpHistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [fetchedCount, setFetchedCount] = useState(0);

  const [search, setSearch] = useState("");
  const [assignmentFilter, setAssignmentFilter] = useState<
    "all" | IPAssignmentType
  >("all");
  const [interfaceFilter, setInterfaceFilter] = useState<string>("all");
  const [ipTypeFilter, setIpTypeFilter] = useState<"all" | IPType>("all");
  const [activeOnly, setActiveOnly] = useState(false);
  const [sinceDate, setSinceDate] = useState("");
  const [untilDate, setUntilDate] = useState("");
  const [currentPage, setCurrentPage] = useState(1);

  const fetchIpHistory = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const params = new URLSearchParams({
        limit: String(MAX_FETCH_LIMIT),
        offset: "0",
        active_only: activeOnly ? "true" : "false",
      });
      const response = await fetchWithAuth(
        `/devices/${deviceId}/ip-history?${params.toString()}`,
      );
      if (!response.ok) {
        if (response.status === 404) {
          setError(stableT("deviceIpHistoryTab.historyNotAvailable"));
        } else if (response.status === 403) {
          setError(stableT("deviceIpHistoryTab.noPermission"));
        } else {
          setError(stableT("deviceIpHistoryTab.failedWithStatus", { status: response.status }));
        }
        return;
      }
      const json = (await response.json()) as DeviceIpHistoryResponse;
      const payload = json.data ?? [];
      setEntries(Array.isArray(payload) ? payload : []);
      setFetchedCount(
        typeof json.count === "number"
          ? json.count
          : Array.isArray(payload)
            ? payload.length
            : 0,
      );
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : stableT("deviceIpHistoryTab.failedToFetchIpHistory"),
      );
    } finally {
      setLoading(false);
    }
  }, [activeOnly, deviceId, stableT]);

  useEffect(() => {
    fetchIpHistory();
  }, [fetchIpHistory]);

  const interfaceNames = useMemo(() => {
    const names = new Set<string>();
    for (const row of entries) {
      const value = row.interfaceName?.trim();
      if (value) names.add(value);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [entries]);

  const filteredRows = useMemo(() => {
    const searchLower = search.trim().toLowerCase();
    const since = sinceDate ? new Date(`${sinceDate}T00:00:00`) : null;
    const until = untilDate ? new Date(`${untilDate}T23:59:59`) : null;

    return entries.filter((row) => {
      const interfaceName = row.interfaceName ?? "";
      const ipAddress = row.ipAddress ?? "";
      const ipType = row.ipType ?? "ipv4";
      const assignment = row.assignmentType ?? "unknown";

      if (assignmentFilter !== "all" && assignment !== assignmentFilter)
        return false;
      if (interfaceFilter !== "all" && interfaceName !== interfaceFilter)
        return false;
      if (ipTypeFilter !== "all" && ipType !== ipTypeFilter) return false;

      if (since) {
        const rowLastSeen = row.lastSeen ? new Date(row.lastSeen) : null;
        if (!rowLastSeen || rowLastSeen < since) return false;
      }

      if (until) {
        const rowFirstSeen = row.firstSeen ? new Date(row.firstSeen) : null;
        if (!rowFirstSeen || rowFirstSeen > until) return false;
      }

      if (searchLower) {
        const haystack = [
          interfaceName,
          ipAddress,
          ipType,
          assignment,
          row.macAddress ?? "",
          row.gateway ?? "",
          row.subnetMask ?? "",
          ...(row.dnsServers ?? []),
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(searchLower)) return false;
      }

      return true;
    });
  }, [
    entries,
    assignmentFilter,
    interfaceFilter,
    ipTypeFilter,
    sinceDate,
    untilDate,
    search,
  ]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const startIndex = (currentPage - 1) * PAGE_SIZE;
  const paginatedRows = filteredRows.slice(startIndex, startIndex + PAGE_SIZE);

  useEffect(() => {
    setCurrentPage(1);
  }, [
    assignmentFilter,
    interfaceFilter,
    ipTypeFilter,
    sinceDate,
    untilDate,
    search,
    activeOnly,
  ]);

  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [currentPage, totalPages]);

  const clearFilters = () => {
    setSearch("");
    setAssignmentFilter("all");
    setInterfaceFilter("all");
    setIpTypeFilter("all");
    setSinceDate("");
    setUntilDate("");
    setCurrentPage(1);
  };

  const hasFilters = Boolean(
    search ||
    assignmentFilter !== "all" ||
    interfaceFilter !== "all" ||
    ipTypeFilter !== "all" ||
    sinceDate ||
    untilDate,
  );

  const missing = <MissingValue reason="notReported" />;
  // An entry of an older agent can come without an id.
  const rowIds = new Map(
    paginatedRows.map((row, index) => [
      row,
      row.id ??
        `${row.interfaceName ?? "iface"}-${row.ipAddress ?? "ip"}-${index}`,
    ]),
  );
  const columns: HistoryColumn<DeviceIpHistoryEntry>[] = [
    {
      id: "interface",
      label: t("deviceIpHistoryTab.interface"),
      card: "subtitle",
      cell: (row) =>
        row.interfaceName ? (
          <span className="font-medium">{row.interfaceName}</span>
        ) : (
          missing
        ),
    },
    {
      id: "ipAddress",
      label: t("deviceIpHistoryTab.ipAddress"),
      card: "title",
      cell: (row) =>
        row.ipAddress ? (
          <span className="font-mono text-xs text-muted-foreground max-sm:text-sm max-sm:text-foreground">
            {row.ipAddress}
          </span>
        ) : (
          missing
        ),
    },
    {
      id: "type",
      label: t("deviceIpHistoryTab.type"),
      cell: (row) => (
        <span className="inline-flex rounded px-1.5 py-0.5 text-xs font-medium bg-muted text-muted-foreground">
          {(row.ipType ?? "ipv4").toUpperCase()}
        </span>
      ),
    },
    {
      id: "assignment",
      label: t("deviceIpHistoryTab.assignment"),
      cell: (row) => (
        <span
          className={`inline-flex rounded px-1.5 py-0.5 text-xs font-medium ${badgeClassForAssignment(row.assignmentType)}`}
        >
          {formatAssignment(row.assignmentType, t)}
        </span>
      ),
    },
    {
      id: "firstSeen",
      label: t("deviceIpHistoryTab.firstSeen"),
      cell: (row) => (
        <span className="text-muted-foreground">
          {row.firstSeen ? formatDateTime(row.firstSeen) : missing}
        </span>
      ),
    },
    {
      id: "lastSeen",
      label: t("deviceIpHistoryTab.lastSeen"),
      cell: (row) => (
        <span className="text-muted-foreground">
          {row.lastSeen ? formatDateTime(row.lastSeen) : missing}
        </span>
      ),
    },
    {
      id: "status",
      label: t("deviceIpHistoryTab.status"),
      cell: (row) => (
        <span
          className={`inline-flex rounded px-1.5 py-0.5 text-xs font-medium ${
            row.isActive
              ? "bg-green-500/10 text-green-600"
              : "bg-muted text-muted-foreground"
          }`}
        >
          {row.isActive
            ? t("deviceIpHistoryTab.active")
            : t("deviceIpHistoryTab.inactive")}
        </span>
      ),
    },
  ];

  if (loading) {
    return (
      <div className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-3 text-sm text-muted-foreground">
            {t("deviceIpHistoryTab.loadingIpHistory")}
          </p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchIpHistory}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t("deviceIpHistoryTab.retry")}{" "}
        </button>
      </div>
    );
  }

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs max-md:p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Network className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-lg font-semibold">
            {t("deviceIpHistoryTab.ipAssignmentHistory")}
          </h3>
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {filteredRows.length === fetchedCount
              ? fetchedCount
              : `${filteredRows.length} / ${fetchedCount}`}
          </span>
        </div>
        <button
          type="button"
          onClick={fetchIpHistory}
          className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t("deviceIpHistoryTab.refresh")}{" "}
        </button>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <div className="relative min-w-[220px] flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            placeholder={t("deviceIpHistoryTab.searchIpInterfaceGatewayDns")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="w-full rounded-md border bg-background py-2 pl-9 pr-3 text-sm placeholder:text-muted-foreground focus:outline-hidden focus:ring-2 focus:ring-primary/20"
          />
        </div>

        <select
          value={assignmentFilter}
          onChange={(event) =>
            setAssignmentFilter(event.target.value as "all" | IPAssignmentType)
          }
          className="max-w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20"
        >
          {ASSIGNMENT_TYPES.map((value) => (
            <option key={value} value={value}>
              {value === "all"
                ? t("deviceIpHistoryTab.allAssignments")
                : formatAssignment(value, t)}
            </option>
          ))}
        </select>

        <select
          value={interfaceFilter}
          onChange={(event) => setInterfaceFilter(event.target.value)}
          className="max-w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20"
        >
          <option value="all">{t("deviceIpHistoryTab.allInterfaces")}</option>
          {interfaceNames.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>

        <select
          value={ipTypeFilter}
          onChange={(event) =>
            setIpTypeFilter(event.target.value as "all" | IPType)
          }
          className="max-w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20"
        >
          <option value="all">{t("deviceIpHistoryTab.allIpTypes")}</option>
          <option value="ipv4">{t("deviceIpHistoryTab.ipv4")}</option>
          <option value="ipv6">{t("deviceIpHistoryTab.ipv6")}</option>
        </select>

        <label className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            className="h-4 w-4 accent-primary"
            checked={activeOnly}
            onChange={(event) => setActiveOnly(event.target.checked)}
          />
          {t("deviceIpHistoryTab.activeOnly")}{" "}
        </label>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <label className="inline-flex items-center gap-2 text-sm text-muted-foreground">
          <Clock3 className="h-4 w-4" />
          {t("deviceIpHistoryTab.since")}{" "}
          <input
            type="date"
            value={sinceDate}
            onChange={(event) => setSinceDate(event.target.value)}
            className="rounded-md border bg-background px-2 py-1.5 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20"
          />
        </label>
        <label className="inline-flex items-center gap-2 text-sm text-muted-foreground">
          {t("deviceIpHistoryTab.until")}{" "}
          <input
            type="date"
            value={untilDate}
            onChange={(event) => setUntilDate(event.target.value)}
            className="rounded-md border bg-background px-2 py-1.5 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20"
          />
        </label>
        {hasFilters && (
          <button
            type="button"
            onClick={clearFilters}
            className="inline-flex items-center gap-1.5 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
            {t("deviceIpHistoryTab.clearFilters")}{" "}
          </button>
        )}
      </div>

      <HistoryTable
        label={t("deviceIpHistoryTab.ipAssignmentHistory")}
        columns={columns}
        rows={paginatedRows}
        getRowId={(row) => rowIds.get(row)!}
        total={filteredRows.length}
        offset={startIndex}
        empty={
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            {hasFilters
              ? t("deviceIpHistoryTab.noIpAssignmentsMatchYourFilters")
              : t("deviceIpHistoryTab.noIpHistoryReportedYet")}
          </p>
        }
        scrollBox="tall"
        className="mt-4 overflow-hidden rounded-md sm:border"
        testId="ip-history"
      />

      {totalPages > 1 && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-muted-foreground">
            {t("deviceIpHistoryTab.showing")} {startIndex + 1} -{" "}
            {Math.min(startIndex + PAGE_SIZE, filteredRows.length)}{" "}
            {t("deviceIpHistoryTab.of")} {filteredRows.length}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setCurrentPage(1)}
              disabled={currentPage === 1}
              className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t("deviceIpHistoryTab.first")}{" "}
            </button>
            <button
              type="button"
              aria-label={t("common:actions.previousPage")}
              onClick={() => setCurrentPage((page) => Math.max(1, page - 1))}
              disabled={currentPage === 1}
              className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="min-w-[100px] text-center text-sm">
              {t("deviceIpHistoryTab.page")} {currentPage}{" "}
              {t("deviceIpHistoryTab.of")} {totalPages}
            </span>
            <button
              type="button"
              aria-label={t("common:actions.nextPage")}
              onClick={() =>
                setCurrentPage((page) => Math.min(totalPages, page + 1))
              }
              disabled={currentPage === totalPages}
              className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setCurrentPage(totalPages)}
              disabled={currentPage === totalPages}
              className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t("deviceIpHistoryTab.last")}{" "}
            </button>
          </div>
        </div>
      )}

      {fetchedCount >= MAX_FETCH_LIMIT && (
        <p className="mt-3 text-xs text-muted-foreground">
          {t("deviceIpHistoryTab.showingTheMostRecent")} {MAX_FETCH_LIMIT}{" "}
          {t(
            "deviceIpHistoryTab.assignmentsNarrowFiltersToInspectSpecific",
          )}{" "}
        </p>
      )}
    </div>
  );
}
