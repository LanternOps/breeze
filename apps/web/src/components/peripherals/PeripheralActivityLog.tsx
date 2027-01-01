import { useState } from "react";
import { RefreshCw, ChevronLeft, ChevronRight } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { FilterSelect } from "../shared/FilterSelect";
import { useTranslation } from "react-i18next";
import { EmptyState } from "../shared/EmptyState";
import HashLink from "../shared/HashLink";
import { SearchBox } from "../shared/filter/SearchBox";
import { MissingValue, NoMatchState, ReadRegion, readBody, useRead } from "../shared/states";
import { readChoice, readText, useHashParams } from "../../lib/useHashParams";
import { useDeviceFacts } from "../incidents/useDeviceNames";
import { useDeviceConnect } from "../remote/useDeviceConnect";
import { RowDevice } from "../security/RowDevice";
import { RowOrganization, useShowRowOrganization } from "../security/RowOrganization";
import { UnsavedFormsContext, useUnsavedForms } from "../settings/unsavedForms";
import AllowPeripheral, { type BlockedPeripheral } from "./AllowPeripheral";
import { PERIPHERAL_TABS, policyHash, useMayChangePolicy, viewOf } from "./peripheralView";
import { rowsIn } from "../security/readListBody";
import { useListPaging } from "../security/useListPaging";

type PeripheralEvent = {
  id: string;
  orgId?: string;
  eventType: string;
  peripheralType: string;
  vendor?: string;
  product?: string;
  serialNumber?: string;
  deviceId: string;
  deviceName?: string | null;
  policyId?: string;
  policyName?: string | null;
  occurredAt: string;
  details?: Record<string, unknown>;
};

const EVENT_TYPES = ["connected", "disconnected", "blocked", "mounted_read_only", "policy_override"] as const;

const eventTypeBadge: Record<string, string> = {
  connected: "bg-success/15 text-success-ink border-success/30",
  disconnected: "bg-muted text-muted-foreground border-border",
  blocked: "bg-destructive/15 text-destructive-ink border-destructive/30",
  mounted_read_only: "bg-warning/15 text-warning-ink border-warning/30",
  policy_override: "bg-blue-500/20 text-blue-700 border-blue-500/40",
};

/** What the agent reports as the type of a peripheral. */
const PERIPHERAL_TYPES = ["usb", "bluetooth"] as const;
const LIMIT = 50;
/** The longest names that the server takes. */
const MOST_TYPE = 40;
const MOST_VENDOR = 255;
/** The longest period the server reads at once. */
const MOST_DAYS = 90;

/** The period of two chosen days, both included, in the reader's own time; without a day, the last 24 hours. */
function periodOf(from: string, to: string): { start?: string; end?: string; problem?: "order" | "tooLong" } {
  const start = from ? new Date(`${from}T00:00:00`) : null;
  const end = to ? new Date(`${to}T23:59:59.999`) : null;
  if ((start && Number.isNaN(start.getTime())) || (end && Number.isNaN(end.getTime()))) return {};
  const until = end ?? new Date();
  if (start && start > until) return { problem: "order" };
  if (start && until.getTime() - start.getTime() > MOST_DAYS * 86_400_000) return { problem: "tooLong" };
  return { ...(start ? { start: start.toISOString() } : {}), ...(end ? { end: end.toISOString() } : {}) };
}

/** What to call a peripheral; empty when nothing tells it apart, and then no exception can match it. */
const nameOf = ({ product, vendor, serialNumber }: PeripheralEvent) => product || vendor || serialNumber || "";

/** A blocked peripheral that can be told apart, of a policy that this person can read. */
const mayBeAllowed = (event: PeripheralEvent): event is PeripheralEvent & BlockedPeripheral =>
  event.eventType === "blocked" && Boolean(event.policyId && event.policyName && nameOf(event));

interface ActivityPage {
  events: PeripheralEvent[];
  total: number;
}

export default function PeripheralActivityLog() {
  const { t } = useTranslation("peripherals");
  const showOrg = useShowRowOrganization();
  const connect = useDeviceConnect();
  // Allowing a blocked peripheral changes its policy, which asks for this permission.
  const { mayWrite, refused } = useMayChangePolicy();
  const [allowing, setAllowing] = useState<(BlockedPeripheral & { id: string }) | null>(null);
  const { register, leaveViewDialog } = useUnsavedForms({ view: "activity/", viewOf });

  // Filters and page are in the address: `#activity&event=blocked&page=2`.
  const [params, setParams] = useHashParams(PERIPHERAL_TABS);
  const day = (key: string) => {
    const value = params?.[key]?.[0] ?? "";
    return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) ? value : "";
  };
  const filterEventType = readChoice(params, "event", EVENT_TYPES) ?? "";
  const filterPeripheralType = readText(params, "type", MOST_TYPE) ?? "";
  const filterVendor = readText(params, "vendor", MOST_VENDOR) ?? "";
  const filterFrom = day("from");
  const filterTo = day("to");
  const page = Math.max(1, Math.floor(Number(readText(params, "page", 6))) || 1);
  const limit = LIMIT;
  const offset = (page - 1) * limit;
  const setFilter = (patch: Record<string, string | null>) => setParams({ ...patch, page: null });
  const goToPage = (next: number) => setParams({ page: next > 1 ? String(next) : null });

  const filters = [filterEventType, filterPeripheralType, filterVendor, filterFrom, filterTo];
  // An end without a start would lie before "the last 24 hours": it means that one day.
  const period = periodOf(filterFrom || filterTo, filterTo);
  const answer = useRead<ActivityPage>(params && !period.problem ? JSON.stringify([offset, ...filters]) : null, async (_key, signal) => {
    const params = new URLSearchParams();
    if (filterEventType) params.set("eventType", filterEventType);
    if (filterPeripheralType)
      params.set("peripheralType", filterPeripheralType);
    if (filterVendor) params.set("vendor", filterVendor.trim());
    if (period.start) params.set("start", period.start);
    if (period.end) params.set("end", period.end);
    params.set("limit", String(limit));
    params.set("offset", String(offset));
    const body = await readBody<PeripheralEvent[] | { data?: PeripheralEvent[]; total?: number; pagination?: { total?: number } }>(
      await fetchWithAuth(`/peripherals/activity?${params.toString()}`, { signal }),
    );
    if (Array.isArray(body)) return { events: body, total: body.length };
    const events = rowsIn(body.data);
    return { events, total: body.pagination?.total ?? body.total ?? events.length };
  }, { keepOnFailure: (data) => data.events.length > 0 });
  const { read, totalPages, known } = useListPaging(answer, {
    listKey: JSON.stringify(filters),
    page,
    goToPage,
    rowsOf: (data: ActivityPage) => data.events.length,
    pagesOf: (data: ActivityPage) => Math.ceil(data.total / limit),
  });
  const total = known?.total ?? 0;
  const clearFilters = () => setFilter({ event: null, type: null, vendor: null, from: null, to: null });
  const factsOf = useDeviceFacts(read.data?.events.map((event) => event.deviceId) ?? [], null, read.data, true);

  const handlePrev = () => goToPage(page - 1);
  const handleNext = () => goToPage(page + 1);
  const hasPrev = offset > 0;

  return (
    <div className="space-y-4">
      {/* Filter bar */}
      <div className="flex flex-wrap items-center gap-3">
        <FilterSelect
          label={t("peripheralActivityLog.eventFilterLabel")}
          value={filterEventType}
          onChange={(e) => setFilter({ event: e.target.value || null })}
          className="h-9"
        >
          <option value="">{t("peripheralActivityLog.allEvents")}</option>
          <option value="connected">
            {t("peripheralActivityLog.events.connected")}
          </option>
          <option value="disconnected">
            {t("peripheralActivityLog.events.disconnected")}
          </option>
          <option value="blocked">
            {t("peripheralActivityLog.events.blocked")}
          </option>
          <option value="mounted_read_only">
            {t("peripheralActivityLog.events.mounted_read_only")}
          </option>
          <option value="policy_override">
            {t("peripheralActivityLog.events.policy_override")}
          </option>
        </FilterSelect>
        <FilterSelect
          label={t("peripheralActivityLog.peripheralType")}
          value={filterPeripheralType}
          onChange={(e) => setFilter({ type: e.target.value || null })}
          className="h-9"
        >
          <option value="">{t("peripheralActivityLog.allTypes")}</option>
          {[...new Set([...PERIPHERAL_TYPES, filterPeripheralType].filter(Boolean))].map((type) => (
            <option key={type} value={type}>
              {t(/* i18n-dynamic */ `peripheralActivityLog.types.${type}`, { defaultValue: type })}
            </option>
          ))}
        </FilterSelect>
        <div className="flex h-9 items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
          <SearchBox
            value={filterVendor}
            // Kept as typed: trimmed here, a pause would eat the space before the next word.
            onChange={(vendor) => setFilter({ vendor: vendor.trim() ? vendor : null })}
            scope={t("peripheralActivityLog.vendorExact")}
            testId="peripheral-activity-vendor"
          />
        </div>
        {([["from", filterFrom], ["to", filterTo]] as const).map(([key, day]) => (
          <label key={key} className="flex items-center gap-2 text-sm">
            {t(/* i18n-dynamic */ `peripheralActivityLog.${key}`)}
            <input
              type="date"
              value={day}
              onChange={(e) => setFilter({ [key]: e.target.value || null })}
              className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
          </label>
        ))}
        <button
          type="button"
          onClick={read.reload}
          aria-label={t("common:actions.refresh")}
          className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted ml-auto"
        >
          <RefreshCw className="h-4 w-4" />
        </button>
      </div>

      {/* In sight wherever the event stands in the list: it can say that the policy cannot be opened or changed. */}
      <UnsavedFormsContext.Provider value={register}>
        <div className="sticky top-0 z-10 bg-background py-2 empty:hidden">
          {allowing && <AllowPeripheral key={allowing.id} event={allowing} onClose={() => setAllowing(null)} />}
        </div>
      </UnsavedFormsContext.Provider>
      {period.problem ? (
        <p role="alert" className="text-sm text-destructive-ink">
          {t(/* i18n-dynamic */ `peripheralActivityLog.period.${period.problem}`, { days: MOST_DAYS })}
        </p>
      ) : (
      <>
      {params && !filterFrom && (
        <p className="text-sm text-muted-foreground">
          {filterTo ? t("peripheralActivityLog.period.oneDay") : t("peripheralActivityLog.period.lastDay")}
        </p>
      )}
      <ReadRegion
        read={read}
        label={t("peripheralPage.tabs.activity")}
        errorTitle={t("peripheralActivityLog.errors.fetch")}
        layout="rows"
        testId="peripheral-activity"
      >
        {({ events }) => (
          <div className="space-y-4">
        {refused && events.some(mayBeAllowed) && (
          <p className="text-sm text-muted-foreground">{t("peripheralActivityLog.mayNotAllow")}</p>
        )}
        {events.length === 0 ? (
          filters.some(Boolean) ? (
            <NoMatchState object={t('common:stateParts.objects.events')} onClearFilters={clearFilters} testId="peripheral-activity-no-match" />
          ) : (
            <EmptyState title={t("peripheralActivityLog.empty")} testId="peripheral-activity-none" />
          )
        ) : (
      <div className="rounded-lg border bg-card shadow-xs">
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">
                    {t("peripheralActivityLog.columns.occurredAt")}
                  </th>
                  <th className="px-4 py-3">
                    {t("peripheralActivityLog.columns.eventType")}
                  </th>
                  <th className="px-4 py-3">
                    {t("peripheralActivityLog.peripheralType")}
                  </th>
                  <th className="px-4 py-3">
                    {t("peripheralActivityLog.vendor")}
                  </th>
                  <th className="px-4 py-3">
                    {t("peripheralActivityLog.columns.product")}
                  </th>
                  <th className="px-4 py-3">
                    {t("peripheralActivityLog.columns.serialNumber")}
                  </th>
                  {showOrg && <th className="px-4 py-3">{t("common:labels.organization")}</th>}
                  <th className="px-4 py-3">
                    {t("peripheralActivityLog.columns.device")}
                  </th>
                  <th className="px-4 py-3">
                    {t("peripheralActivityLog.columns.policy")}
                  </th>
                  {mayWrite && <th className="sticky right-0 bg-muted px-4 py-3"><span className="sr-only">{t("common:labels.actions")}</span></th>}
                </tr>
              </thead>
              <tbody className="divide-y">
                {events.map((event) => (
                  <tr key={event.id} className="text-sm">
                    <td className="px-4 py-3 text-xs text-muted-foreground whitespace-nowrap">
                      {formatDateTime(event.occurredAt)}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${eventTypeBadge[event.eventType] ?? "bg-muted text-muted-foreground"}`}
                      >
                        {t(/* i18n-dynamic */ `peripheralActivityLog.events.${event.eventType}`, {
                          defaultValue: event.eventType.replaceAll("_", " "),
                        })}{" "}
                        {/* i18n-dynamic */}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {t(/* i18n-dynamic */ `peripheralActivityLog.types.${event.peripheralType}`, {
                        defaultValue: event.peripheralType,
                      })}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {event.vendor || <MissingValue reason="notReported" />}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {event.product || <MissingValue reason="notReported" />}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-muted-foreground">
                      {event.serialNumber || <MissingValue reason="notReported" />}
                    </td>
                    {showOrg && <td className="px-4 py-3"><RowOrganization orgId={event.orgId} /></td>}
                    <td className="px-4 py-3">
                      <RowDevice
                        deviceId={event.deviceId}
                        name={event.deviceName}
                        facts={factsOf(event.deviceId)}
                        onConnect={connect.open}
                        linkTestId="peripheral-activity-device-link"
                      />
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {/* Without its name the policy is not this person's to read: a link to it would fail. */}
                      {event.policyId && event.policyName ? (
                        <HashLink hash={policyHash(event.policyId)} className="text-primary hover:underline" data-testid="peripheral-activity-policy-name">
                          {event.policyName}
                        </HashLink>
                      ) : event.policyId ? `${event.policyId.slice(0, 8)}...` : <MissingValue reason="none" />}
                    </td>
                    {mayWrite && (
                      <td className="sticky right-0 whitespace-nowrap bg-card px-4 py-1.5 text-right">
                        {mayBeAllowed(event) && (
                          <button
                            type="button"
                            onClick={() => setAllowing(event)}
                            aria-label={t("peripheralActivityLog.allowNamed", { name: nameOf(event) })}
                            className="inline-flex h-8 items-center rounded-md border bg-background px-3 text-xs font-medium hover:bg-muted"
                          >
                            {t("peripheralActivityLog.allow")}
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
      </div>
        )}
          </div>
        )}
      </ReadRegion>
      </>
      )}

      {/* Pagination */}
      {!period.problem && totalPages > 1 && (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>
            {t("peripheralActivityLog.pagination", {
              from: offset + 1,
              to: Math.min(offset + limit, total),
              total,
            })}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handlePrev}
              disabled={!hasPrev}
              className="inline-flex h-8 items-center gap-1 rounded-md border px-3 text-xs font-medium hover:bg-muted disabled:opacity-50"
            >
              <ChevronLeft className="h-3 w-3" />{" "}
              {t("peripheralActivityLog.prev")}
            </button>
            <button
              type="button"
              onClick={handleNext}
              disabled={offset + limit >= total}
              className="inline-flex h-8 items-center gap-1 rounded-md border px-3 text-xs font-medium hover:bg-muted disabled:opacity-50"
            >
              {t("common:actions.next")} <ChevronRight className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}
      {connect.dialog}
      {leaveViewDialog}
    </div>
  );
}
