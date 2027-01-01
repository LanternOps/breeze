import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { fetchWithAuth } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import { useHashParams } from "../../lib/useHashParams";
import { useDeviceFacts } from "../incidents/useDeviceNames";
import { useDeviceConnect } from "../remote/useDeviceConnect";
import { RowDevice } from "../security/RowDevice";
import { rowsIn } from "../security/readListBody";
import { UnsavedFormsContext, useUnsavedForms } from "../settings/unsavedForms";
import AccessDenied from "../shared/AccessDenied";
import { EmptyState } from "../shared/EmptyState";
import { FilterBar, useListFilterHash } from "../shared/filter";
import { ListPager, ObjectList, type ListQueryState, type ListSource, type ObjectAction, type Page } from "../shared/list";
import { LoadErrorState, NoMatchState, loadErrorFromThrown, readBody, type LoadError } from "../shared/states";
import AllowPeripheral, { type BlockedPeripheral } from "./AllowPeripheral";
import { EVENT_COLUMNS, peripheralEventColumns } from "./peripheralEventColumns";
import {
  EVENT_LEGACY_KEYS, MOST_DAYS, MOST_VENDOR, eventFilterFields, eventFilterParams, eventFilterSupports, eventTypeLabel, mayBeAllowed, nameOf, periodOf,
  type EventFilterParams, type PeripheralEvent,
} from "./peripheralEvents";
import { PERIPHERAL_TABS, useMayChangePolicy, viewOf } from "./peripheralView";

interface EventQuery extends EventFilterParams {
  vendor: string;
  limit: number;
  offset: number;
}

const toServerQuery = ({ filter, search, page, pageSize }: ListQueryState): EventQuery => ({
  ...eventFilterParams(filter),
  vendor: search.trim(),
  limit: pageSize,
  offset: (page - 1) * pageSize,
});

/** What is on screen: the rows, or the failure that took their place. */
type Shown =
  | { orgId: string | null; rows: PeripheralEvent[] }
  /** `total`: what an earlier page said of the same events. */
  | { orgId: string | null; failed: LoadError; query: EventQuery; total: number | null };

const NO_EVENTS: PeripheralEvent[] = [];
const PAGE_SIZES = [50] as const;

export default function PeripheralActivityLog() {
  const { t } = useTranslation("peripherals");
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const { open: openConnect, dialog: connectDialog } = useDeviceConnect();
  // Allowing a blocked peripheral changes its policy, which asks for this permission.
  const { refused } = useMayChangePolicy();
  const [allowing, setAllowing] = useState<(BlockedPeripheral & { id: string }) | null>(null);
  const { register, leaveViewDialog } = useUnsavedForms({ view: "activity/", viewOf });

  // The page holds the filter: the period it chooses may be one that is not asked for.
  const supports = useMemo(() => eventFilterSupports(t("peripheralActivityLog.filterNotHere")), [t]);
  const filterState = useListFilterHash({ knownTabs: PERIPHERAL_TABS, legacyKeys: EVENT_LEGACY_KEYS, supports });
  const [, setParams] = useHashParams(PERIPHERAL_TABS);
  const fields = useMemo(() => eventFilterFields(t, filterState.filter), [t, filterState.filter]);
  const chosen = eventFilterParams(filterState.held ? null : filterState.filter);
  const { problem } = periodOf(chosen);

  const [shown, setShown] = useState<Shown | null>(null);
  const now = shown?.orgId === currentOrgId ? shown : null;
  const rows = now && "rows" in now ? now.rows : NO_EVENTS;
  const failure = now && "failed" in now ? now : null;
  // The question whose rows are on screen. The same one again is a refresh.
  const answered = useRef<string | null>(null);
  const counted = useRef<{ set: string; total: number } | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  // A read that starts over, without the rows that are there.
  const [restarts, setRestarts] = useState(0);
  const restart = () => setRestarts((n) => n + 1);

  const load = useCallback(async (query: EventQuery, signal: AbortSignal): Promise<Page<PeripheralEvent>> => {
    const question = JSON.stringify([currentOrgId, query]);
    const sameEvents = JSON.stringify([currentOrgId, { ...query, offset: 0 }]);
    const isRefresh = answered.current === question;
    if (!isRefresh) answered.current = null;
    try {
      const period = periodOf(query);
      if (period.problem) throw { kind: "invalid", message: "", retryable: false };
      const params = new URLSearchParams();
      if (query.eventType) params.set("eventType", query.eventType);
      if (query.peripheralType) params.set("peripheralType", query.peripheralType);
      if (query.vendor) params.set("vendor", query.vendor);
      if (period.start) params.set("start", period.start);
      if (period.end) params.set("end", period.end);
      params.set("limit", String(query.limit));
      params.set("offset", String(query.offset));
      const body = await readBody<PeripheralEvent[] | { data?: PeripheralEvent[]; total?: number; pagination?: { total?: number } }>(
        await fetchWithAuth(`/peripherals/activity?${params.toString()}`, { signal }),
      );
      const events = Array.isArray(body) ? body : rowsIn(body.data);
      const total = (Array.isArray(body) ? undefined : body.pagination?.total ?? body.total) ?? events.length;
      if (!signal.aborted) {
        answered.current = question;
        counted.current = { set: sameEvents, total };
        setShown({ orgId: currentOrgId, rows: events });
      }
      return { rows: events, total };
    } catch (err) {
      if (!signal.aborted) {
        const error = loadErrorFromThrown(err);
        const refusal = error?.kind === "forbidden";
        // A failed refresh leaves the rows on screen; a refusal and any other failure take their place.
        if (error && (!isRefresh || refusal)) {
          answered.current = null;
          setShown({ orgId: currentOrgId, failed: error, query, total: counted.current?.set === sameEvents ? counted.current.total : null });
        }
        if (isRefresh && refusal) setRestarts((n) => n + 1);
      }
      throw err;
    }
  }, [currentOrgId]);

  // "Nothing" cannot stay under a refresh that fails, so an empty list is read as a new one.
  const refresh = () => (rows.length > 0 ? setRefreshToken((n) => n + 1) : restart());

  // A peripheral to allow is one of the organization it was chosen in.
  useEffect(() => setAllowing(null), [currentOrgId]);

  const ids = useMemo(() => rows.map(({ deviceId }) => deviceId), [rows]);
  const factsOf = useDeviceFacts(ids, null, rows, true);
  const columns = useMemo(() => peripheralEventColumns(t, (event) => (
    <RowDevice
      deviceId={event.deviceId}
      name={event.deviceName}
      facts={factsOf(event.deviceId)}
      onConnect={openConnect}
      linkTestId="peripheral-activity-device-link"
    />
  )), [t, factsOf, openConnect]);

  const actions: ObjectAction<PeripheralEvent, EventQuery>[] = [{
    id: "allow",
    label: t("peripheralActivityLog.allow"),
    accessibleName: (event) => t("peripheralActivityLog.allowNamed", { name: nameOf(event) }),
    permission: "organizations:write",
    primary: true,
    surfaces: ["row"],
    visibleFor: mayBeAllowed,
    appliesTo: () => true,
    run: async (targets) => {
      const event = targets.mode === "ids" ? rows.find(({ id }) => id === targets.ids[0]) : undefined;
      if (event && mayBeAllowed(event)) setAllowing(event);
    },
  }];
  const source: ListSource<PeripheralEvent, EventQuery> = { kind: "server", toServerQuery, load, supports };

  return (
    <div className="space-y-4">
      {/* In sight wherever the event stands in the list: it can say that the policy cannot be opened or changed. */}
      <UnsavedFormsContext.Provider value={register}>
        <div className="sticky top-0 z-10 bg-background py-2 empty:hidden">
          {allowing && <AllowPeripheral key={allowing.id} event={allowing} onClose={() => setAllowing(null)} />}
        </div>
      </UnsavedFormsContext.Provider>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-1 text-sm text-muted-foreground">
          {filterState.ready && !filterState.held && !problem && !chosen.from && (
            <p>{chosen.to ? t("peripheralActivityLog.period.oneDay") : t("peripheralActivityLog.period.lastDay")}</p>
          )}
          {refused && rows.some(mayBeAllowed) && <p>{t("peripheralActivityLog.mayNotAllow")}</p>}
        </div>
        <button
          type="button"
          onClick={refresh}
          aria-label={t("common:actions.refresh")}
          className="ml-auto inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <ObjectList<PeripheralEvent, EventQuery>
        listId="peripheral-activity"
        label={t("peripheralPage.tabs.activity")}
        object={t("common:stateParts.objects.events")}
        columns={columns}
        defaultColumns={EVENT_COLUMNS}
        source={source}
        sourceKey={String(restarts)}
        refreshToken={refreshToken}
        pageSizes={PAGE_SIZES}
        filterState={filterState}
        getRowId={(event) => event.id}
        getRowLabel={(event) => `${eventTypeLabel(t, event.eventType)}, ${formatDateTime(event.occurredAt)}`}
        rowSelection={false}
        actions={actions}
        toolbar={(list) => (
          <FilterBar
            state={list}
            fields={fields}
            supports={supports}
            advanced={false}
            // The server compares the whole name, so the box says so.
            search={{ scope: t("peripheralActivityLog.vendorExact"), maxLength: MOST_VENDOR }}
            testId="peripheral-activity-filter"
          />
        )}
        states={{
          empty: <EmptyState title={t("peripheralActivityLog.empty")} testId="peripheral-activity-none" />,
          noMatch: (
            <NoMatchState object={t("common:stateParts.objects.events")} onClearFilters={filterState.clearFilters} testId="peripheral-activity-no-match" />
          ),
          error: problem ? (
            <p role="alert" className="text-sm text-destructive-ink">
              {t(/* i18n-dynamic */ `peripheralActivityLog.period.${problem}`, { days: MOST_DAYS })}
            </p>
          ) : failure && (
            <LoadErrorState error={failure.failed} onRetry={restart} title={t("peripheralActivityLog.errors.fetch")} testId="peripheral-activity-error" />
          ),
          forbidden: <AccessDenied testId="peripheral-activity-denied" />,
        }}
        testId="peripheral-activity"
      />
      {/* The list draws no pager under a failure, and the pages before the one that failed can still be read. */}
      {failure && !problem && failure.failed.kind !== "forbidden" && failure.query.offset > 0 && (
        <ListPager
          page={failure.query.offset / failure.query.limit + 1}
          pageSize={PAGE_SIZES[0]}
          pageSizes={PAGE_SIZES}
          total={failure.total}
          pageRowCount={0}
          onPageChange={(page) => setParams({ page: page > 1 ? String(page) : null })}
          onPageSizeChange={() => {}}
          testId="peripheral-activity-failed-pager"
        />
      )}
      {connectDialog}
      {leaveViewDialog}
    </div>
  );
}
