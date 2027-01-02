import { useCallback, useEffect, useRef, useState } from "react";
import { Clock3, Network, RefreshCw, Search, X } from "lucide-react";
import { formatNumber } from "@/lib/i18n/format";
import { formatDateTime as formatUserDateTime } from "@/lib/dateTimeFormat";
import { endOfLocalDayIso } from "@/lib/localDate";
import { useRecordFetch } from "@/hooks/useRecordOrg";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import "../../lib/i18n";
import { FilterSelect } from '@/components/shared/FilterSelect';
import { CHIP_TONE } from '@/components/shared/chipTones';
import { HistoryTable, type HistoryColumn } from '@/components/shared/history/HistoryTable';
import { useListFocus } from '@/components/shared/list/useListFocus';
import { MissingValue } from '@/components/shared/states/MissingValue';
import { ReadRegion } from '@/components/shared/states/ReadRegion';
import { loadErrorFromThrown, type LoadError } from '@/components/shared/states/loadError';
import { readBody, useRead } from '@/components/shared/states/useRead';
import { DeviceZoneNote, dayBound, isOtherZone, useDeviceTimezone } from "./deviceTimezone";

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

type DeviceIpHistoryPage = {
  data?: DeviceIpHistoryEntry[];
  /** Where the next page starts; null on the last one. */
  nextCursor?: string | null;
  /** On the first page: the interfaces in the whole history of the device. None: it has no history. */
  interfaces?: string[];
  /** There are more interfaces than `interfaces` names. */
  interfacesTruncated?: boolean;
};

/** What "Load more" added to one first page. */
type MorePages = {
  after: DeviceIpHistoryPage;
  rows: DeviceIpHistoryEntry[];
  nextCursor: string | null;
  state: "idle" | "loading" | "failed";
  /** The server refused to go on: what was read before is not shown either. */
  refused?: LoadError;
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
const PAGE_SIZE = 50;
const SEARCH_DELAY_MS = 300;
const ZONE_NOTE_ID = "device-ip-history-time-zone-note";

function formatDateTime(value: string, timeZone: string | undefined): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatUserDateTime(date, {
    timeZone,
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

/**
 * How an address is assigned is no state, so its chip is neutral (DESIGN.md). An IPv4 link-local one stands out:
 * no DHCP server answered. Every IPv6 interface has such an address.
 */
const assignmentTone = ({ assignmentType, ipType }: DeviceIpHistoryEntry): string =>
  assignmentType === "link-local" && ipType !== "ipv6" ? CHIP_TONE.warning : CHIP_TONE.neutral;

const NO_FILTERS = {
  search: "",
  assignment: "all" as "all" | IPAssignmentType,
  interfaceName: "all",
  ipType: "all" as "all" | IPType,
  activeOnly: false,
  since: "",
  until: "",
};
type Filters = typeof NO_FILTERS;

/** The query of the filters that are set; the days are those of the device, as the rows are, or else those of the viewer. */
function filterQuery(filters: Filters, search: string, timezone: string | undefined): URLSearchParams {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (search) params.set("search", search);
  if (filters.assignment !== "all") params.set("assignment", filters.assignment);
  if (filters.interfaceName !== "all") params.set("interface", filters.interfaceName);
  if (filters.ipType !== "all") params.set("ip_type", filters.ipType);
  if (filters.activeOnly) params.set("active_only", "true");
  // Null for a day that is not one.
  const from = endOfLocalDayIso(filters.since)
    && (timezone ? dayBound(filters.since, "start", timezone) : new Date(`${filters.since}T00:00:00`).toISOString());
  if (from) params.set("from", from);
  const until = endOfLocalDayIso(filters.until) && (timezone ? dayBound(filters.until, "end", timezone) : endOfLocalDayIso(filters.until));
  if (until) params.set("to", until);
  return params;
}

export default function DeviceIpHistoryTab({
  deviceId,
}: DeviceIpHistoryTabProps) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation("devices");
  const timezone = useDeviceTimezone();
  // "Clear filters" and the last "Load more" go when they have done their work.
  const rootRef = useRef<HTMLDivElement>(null);
  useListFocus(rootRef, t("deviceIpHistoryTab.ipAssignmentHistory"));
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const change = (next: Partial<Filters>) => setFilters((prev) => ({ ...prev, ...next }));
  /** What was typed, once the typing pauses: the search that the rows are asked with. */
  const [search, setSearch] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSearch(filters.search.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [filters.search]);

  const url = `/devices/${deviceId}/ip-history?${filterQuery(filters, search, timezone)}`;
  const load = useCallback(
    async (path: string, signal?: AbortSignal) =>
      (await readBody<DeviceIpHistoryPage | null>(await fetchWithAuth(path, { signal }))) ?? {},
    [fetchWithAuth],
  );
  const read = useRead(url, load, { keepOnFailure: (page) => (page.data ?? []).length > 0 });
  // The rows stand for the former search until the typing pauses.
  const stale = filters.search.trim() !== search;
  const reading = stale || read.loading;

  // Belongs to the first page that it follows: once another one is shown, also a late answer counts for nothing.
  const [morePages, setMorePages] = useState<MorePages | null>(null);
  const more = morePages !== null && morePages.after === read.data ? morePages : null;
  const shown = more?.refused
    ? { ...read, data: null, error: read.error ?? (read.loading ? null : more.refused) }
    : read;
  const first = shown.data;
  const entries = first ? [...(first.data ?? []), ...(more?.rows ?? [])] : [];
  const nextCursor = more ? more.nextCursor : (first?.nextCursor ?? null);

  const loadMore = async () => {
    if (!first || !nextCursor || reading || more?.state === "loading") return;
    const before = { after: first, rows: more?.rows ?? [], nextCursor };
    const settle = (next: MorePages) => setMorePages((now) => (now?.after === first ? next : now));
    setMorePages({ ...before, state: "loading" });
    try {
      const page = await load(`${url}&cursor=${encodeURIComponent(nextCursor)}`);
      settle({
        after: first,
        rows: [...before.rows, ...(page.data ?? [])],
        nextCursor: page.nextCursor ?? null,
        state: "idle",
      });
    } catch (err) {
      console.error("[devices] more of the IP history could not be read", err);
      const error = loadErrorFromThrown(err);
      const refused = error?.kind === "forbidden" || error?.kind === "notFound" ? error : undefined;
      settle({ ...before, state: "failed", refused });
    }
  };

  // Kept while a filter is read, so that the choice does not vanish under the pointer.
  const [known, setKnown] = useState<{ deviceId: string; names: string[]; cut: boolean }>({ deviceId, names: [], cut: false });
  useEffect(() => {
    if (first?.interfaces) setKnown({ deviceId, names: first.interfaces, cut: first.interfacesTruncated === true });
  }, [deviceId, first]);
  const ofDevice = known.deviceId === deviceId ? known : null;
  const interfaceNames = new Set(ofDevice?.names);
  // The list of the server can be cut: what a row shows can be chosen all the same.
  for (const row of entries) if (row.interfaceName) interfaceNames.add(row.interfaceName);
  if (filters.interfaceName !== "all") interfaceNames.add(filters.interfaceName);

  const clearFilters = () => {
    setFilters(NO_FILTERS);
    setSearch("");
  };

  const hasChoices = Boolean(
    filters.assignment !== "all" ||
    filters.interfaceName !== "all" ||
    filters.ipType !== "all" ||
    filters.since ||
    filters.until,
  );
  const hasFilters = hasChoices || Boolean(filters.search) || filters.activeOnly;
  // By the search of the rows, not by what is being typed.
  const hasFiltersOfRows = hasChoices || Boolean(search) || filters.activeOnly;
  const emptyText = !hasFiltersOfRows || first?.interfaces?.length === 0
    ? t("deviceIpHistoryTab.noIpHistoryReportedYet")
    : hasChoices || search
      ? t("deviceIpHistoryTab.noIpAssignmentsMatchYourFilters")
      : t("deviceIpHistoryTab.noActiveIpAddress");

  const missing = <MissingValue reason="notReported" />;
  // An entry of an older agent can come without an id.
  const rowIds = new Map(
    entries.map((row, index) => [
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
        <span className={`inline-flex rounded px-1.5 py-0.5 text-xs font-medium ${CHIP_TONE.neutral}`}>
          {(row.ipType ?? "ipv4").toUpperCase()}
        </span>
      ),
    },
    {
      id: "assignment",
      label: t("deviceIpHistoryTab.assignment"),
      cell: (row) => (
        <span
          className={`inline-flex rounded px-1.5 py-0.5 text-xs font-medium ${assignmentTone(row)}`}
        >
          {formatAssignment(row.assignmentType, t)}
        </span>
      ),
    },
    {
      id: "firstSeen",
      label: t("deviceIpHistoryTab.firstSeen"),
      fixedOrder: "desc",
      cell: (row) => (
        <span className="text-muted-foreground">
          {row.firstSeen ? formatDateTime(row.firstSeen, timezone) : missing}
        </span>
      ),
    },
    {
      id: "lastSeen",
      label: t("deviceIpHistoryTab.lastSeen"),
      cell: (row) => (
        <span className="text-muted-foreground">
          {row.lastSeen ? formatDateTime(row.lastSeen, timezone) : missing}
        </span>
      ),
    },
    {
      id: "status",
      label: t("deviceIpHistoryTab.status"),
      cell: (row) => (
        <span
          className={`inline-flex rounded px-1.5 py-0.5 text-xs font-medium ${
            row.isActive ? CHIP_TONE.success : CHIP_TONE.neutral
          }`}
        >
          {row.isActive
            ? t("deviceIpHistoryTab.active")
            : t("deviceIpHistoryTab.inactive")}
        </span>
      ),
    },
  ];

  return (
    <div ref={rootRef} className="rounded-lg border bg-card p-6 shadow-xs max-md:p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Network className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-lg font-semibold">
            {t("deviceIpHistoryTab.ipAssignmentHistory")}
          </h3>
          {first && (
            <span
              data-testid="ip-history-count"
              className={`rounded-full px-2 py-0.5 text-xs ${CHIP_TONE.neutral}`}
            >
              {formatNumber(entries.length)}
              {nextCursor && "+"}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={read.reload}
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
            maxLength={200}
            aria-label={t("deviceIpHistoryTab.searchIpInterfaceGatewayDns")}
            placeholder={t("deviceIpHistoryTab.searchIpInterfaceGatewayDns")}
            value={filters.search}
            onChange={(event) => change({ search: event.target.value })}
            className="w-full rounded-md border bg-background py-2 pl-9 pr-3 text-sm placeholder:text-muted-foreground focus:outline-hidden focus:ring-2 focus:ring-primary/20"
          />
        </div>

        <FilterSelect
          label={t("deviceIpHistoryTab.assignment")}
          value={filters.assignment}
          onChange={(event) => change({ assignment: event.target.value as Filters["assignment"] })}
          className="max-w-full"
        >
          {ASSIGNMENT_TYPES.map((value) => (
            <option key={value} value={value}>
              {value === "all"
                ? t("deviceIpHistoryTab.allAssignments")
                : formatAssignment(value, t)}
            </option>
          ))}
        </FilterSelect>

        <FilterSelect
          label={t("deviceIpHistoryTab.interface")}
          value={filters.interfaceName}
          onChange={(event) => change({ interfaceName: event.target.value })}
          className="max-w-full"
        >
          <option value="all">{t("deviceIpHistoryTab.allInterfaces")}</option>
          {[...interfaceNames].map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </FilterSelect>

        <FilterSelect
          label={t("deviceIpHistoryTab.type")}
          value={filters.ipType}
          onChange={(event) => change({ ipType: event.target.value as Filters["ipType"] })}
          className="max-w-full"
        >
          <option value="all">{t("deviceIpHistoryTab.allIpTypes")}</option>
          <option value="ipv4">{t("deviceIpHistoryTab.ipv4")}</option>
          <option value="ipv6">{t("deviceIpHistoryTab.ipv6")}</option>
        </FilterSelect>

        <label className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm text-muted-foreground">
          <input
            type="checkbox"
            className="h-4 w-4 accent-primary"
            checked={filters.activeOnly}
            onChange={(event) => change({ activeOnly: event.target.checked })}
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
            max="9999-12-31"
            aria-describedby={isOtherZone(timezone) ? ZONE_NOTE_ID : undefined}
            value={filters.since}
            onChange={(event) => change({ since: event.target.value })}
            className="rounded-md border bg-background px-2 py-1.5 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20"
          />
        </label>
        <label className="inline-flex items-center gap-2 text-sm text-muted-foreground">
          {t("deviceIpHistoryTab.until")}{" "}
          <input
            type="date"
            max="9999-12-31"
            aria-describedby={isOtherZone(timezone) ? ZONE_NOTE_ID : undefined}
            value={filters.until}
            onChange={(event) => change({ until: event.target.value })}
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
        <DeviceZoneNote zone={timezone} id={ZONE_NOTE_ID} className="basis-full" />
      </div>

      {ofDevice?.cut && (
        <p className="mt-3 text-sm text-muted-foreground">
          {t("deviceIpHistoryTab.interfaceListIsCut")}
        </p>
      )}

      <div className="mt-4">
        <ReadRegion
          read={shown}
          label={t("deviceIpHistoryTab.ipAssignmentHistory")}
          errorTitle={t("deviceIpHistoryTab.failedToFetchIpHistory")}
          layout="rows"
          testId="ip-history"
        >
          {() => (
            <div
              data-testid="ip-history-rows"
              aria-busy={reading || undefined}
              className={reading ? "opacity-60" : undefined}
            >
              <HistoryTable
                label={t("deviceIpHistoryTab.ipAssignmentHistory")}
                columns={columns}
                rows={entries}
                getRowId={(row) => rowIds.get(row)!}
                total={nextCursor ? null : entries.length}
                empty={
                  <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                    {emptyText}
                  </p>
                }
                scrollBox="tall"
                className="overflow-hidden rounded-md sm:border"
                testId="ip-history"
              />
              {nextCursor && (
                <div className="mt-4 flex flex-col items-center gap-2">
                  {more?.state === "failed" && (
                    <p role="alert" className="text-sm text-destructive">
                      {t("deviceIpHistoryTab.loadMoreFailed")}
                    </p>
                  )}
                  <button
                    type="button"
                    data-testid="ip-history-load-more"
                    onClick={() => void loadMore()}
                    aria-disabled={more?.state === "loading" || reading}
                    className="rounded-md border px-4 py-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  >
                    {more?.state === "loading"
                      ? t("deviceIpHistoryTab.loadingMore")
                      : t("deviceIpHistoryTab.loadMore")}
                  </button>
                </div>
              )}
            </div>
          )}
        </ReadRegion>
      </div>
    </div>
  );
}
