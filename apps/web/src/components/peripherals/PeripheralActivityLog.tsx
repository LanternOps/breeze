import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { wasReplaced } from "../../hooks/requestLimit";
import { fetchWithAuth } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import { useCloseWhenSiteLimited } from "../../lib/siteLimit";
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
  EVENT_LEGACY_KEYS, MOST_DAYS, MOST_VENDOR, peripheralEventFilterFields, eventFilterParams, eventFilterSupports, eventTypeLabel, mayBeAllowed, nameOf, periodOf,
  type EventFilterParams, type PeripheralEvent,
} from "./peripheralEvents";
import { PERIPHERAL_TABS, useMayChangePolicy, viewOf } from "./peripheralView";

interface EventQuery extends EventFilterParams {
  vendor: string;
  limit: number;
  offset: number;
  /** Not sent: another number asks the same question again, on the same page. */
  attempt: number;
}

/** A read that failed, and the question it was. `total`: what an earlier page said of the same events. */
interface Failure { error: LoadError; query: EventQuery; total: number | null }

const NO_EVENTS: PeripheralEvent[] = [];
const PAGE_SIZES = [50] as const;

export default function PeripheralActivityLog() {
  const { t } = useTranslation("peripherals");
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const { open: openConnect, dialog: connectDialog } = useDeviceConnect();
  // Allowing a blocked peripheral changes its policy, which asks for this permission.
  const { refused, siteLimited } = useMayChangePolicy();
  const [allowing, setAllowing] = useState<(BlockedPeripheral & { id: string }) | null>(null);
  useCloseWhenSiteLimited(siteLimited, allowing !== null, () => setAllowing(null));
  const { register, leaveViewDialog } = useUnsavedForms({ view: "activity/", viewOf });

  // The page holds the filter: the period it chooses may be one that is not asked for.
  const supports = useMemo(() => eventFilterSupports(t("peripheralActivityLog.filterNotHere")), [t]);
  const filterState = useListFilterHash({ knownTabs: PERIPHERAL_TABS, legacyKeys: EVENT_LEGACY_KEYS, supports });
  const [, setParams] = useHashParams(PERIPHERAL_TABS);
  const fields = useMemo(() => peripheralEventFilterFields(t, filterState.filter), [t, filterState.filter]);
  const chosen = eventFilterParams(filterState.held ? null : filterState.filter);
  const { problem } = periodOf(chosen);

  // The rows that the list holds, also while a page that failed stands in their place.
  const [answer, setAnswer] = useState<{ orgId: string | null; rows: PeripheralEvent[] } | null>(null);
  const rows = answer?.orgId === currentOrgId ? answer.rows : NO_EVENTS;
  const [failure, setFailure] = useState<Failure | null>(null);
  // The question whose rows are on screen. The same one again is a refresh.
  const answered = useRef<string | null>(null);
  const counted = useRef<{ set: string; total: number } | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  // A refused refresh takes the rows away: the list starts over without them.
  const [refusals, setRefusals] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const readPageAgain = () => {
    answered.current = null;
    setAttempt((n) => n + 1);
  };
  const toServerQuery = ({ filter, search, page, pageSize }: ListQueryState): EventQuery => ({
    ...eventFilterParams(filter),
    vendor: search.trim(),
    limit: pageSize,
    offset: (page - 1) * pageSize,
    attempt,
  });

  const load = useCallback(async (query: EventQuery, signal: AbortSignal): Promise<Page<PeripheralEvent>> => {
    const question = JSON.stringify([currentOrgId, { ...query, attempt: 0 }]);
    const sameEvents = JSON.stringify([currentOrgId, { ...query, attempt: 0, offset: 0 }]);
    const isRefresh = answered.current === question;
    if (!isRefresh) {
      answered.current = null;
      setFailure(null);
    }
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
        setAnswer({ orgId: currentOrgId, rows: events });
      }
      return { rows: events, total };
    } catch (err) {
      if (!wasReplaced(signal)) {
        const error = loadErrorFromThrown(err);
        const refusal = error?.kind === "forbidden";
        // A failed refresh leaves the rows on screen; a refusal and any other failure take their place.
        if (error && (!isRefresh || refusal)) {
          answered.current = null;
          setFailure({ error, query, total: counted.current?.set === sameEvents ? counted.current.total : null });
        }
        if (refusal) setAnswer(null);
        if (isRefresh && refusal) setRefusals((n) => n + 1);
      }
      throw err;
    }
  }, [currentOrgId]);

  // "Nothing" cannot stay under a refresh that fails, so an empty list is read as a new one.
  const refresh = () => (rows.length > 0 && !failure ? setRefreshToken((n) => n + 1) : readPageAgain());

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
    visibleFor: (event) => !siteLimited && mayBeAllowed(event),
    appliesTo: () => true,
    run: async (targets) => {
      const event = targets.mode === "ids" ? rows.find(({ id }) => id === targets.ids[0]) : undefined;
      if (event && mayBeAllowed(event)) setAllowing(event);
    },
  }];
  const source: ListSource<PeripheralEvent, EventQuery> = { kind: "server", toServerQuery, load, supports };
  const notRead = failure && (
    <LoadErrorState error={failure.error} onRetry={readPageAgain} title={t("peripheralActivityLog.errors.fetch")} testId="peripheral-activity-error" />
  );

  return (
    <div className="space-y-4">
      {/* In sight wherever the event stands in the list: it can say that the policy cannot be opened or changed. */}
      <UnsavedFormsContext.Provider value={register}>
        <div className="sticky top-0 z-10 bg-background py-2 empty:hidden">
          {allowing && !siteLimited && <AllowPeripheral key={allowing.id} event={allowing} onClose={() => setAllowing(null)} />}
        </div>
      </UnsavedFormsContext.Provider>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-1 text-sm text-muted-foreground">
          {filterState.ready && !filterState.held && !problem && !chosen.from && (
            <p>{chosen.to ? t("peripheralActivityLog.period.oneDay") : t("peripheralActivityLog.period.lastDay")}</p>
          )}
          {refused && !failure && rows.some(mayBeAllowed) && <p>{t("peripheralActivityLog.mayNotAllow")}</p>}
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
        sourceKey={String(refusals)}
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
          ) : notRead,
          timeout: notRead,
          forbidden: <AccessDenied testId="peripheral-activity-denied" />,
        }}
        testId="peripheral-activity"
      />
      {/* The list keeps its pager when it has counted these events. A link to a later page that fails has no count yet. */}
      {failure && !problem && failure.total === null && failure.error.kind !== "forbidden" && failure.query.offset > 0 && (
        <ListPager
          page={failure.query.offset / failure.query.limit + 1}
          pageSize={PAGE_SIZES[0]}
          pageSizes={PAGE_SIZES}
          total={null}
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
