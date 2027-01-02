import { useCallback, useEffect, useRef, useState } from "react";
import { usePageHistory } from "@/lib/usePageHistory";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Download,
  Loader2,
  RefreshCw,
} from "lucide-react";

import { formatNumber } from "@/lib/i18n/format";
import { throwIfNotOk } from "../../lib/httpError";
import { fetchWithAuth } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import { useOpensRecords } from "../../hooks/useOpensRecords";
import { toCsv } from "../../lib/csvExport";
import { downloadBlob } from "../../lib/downloadBlob";
import { useTranslation } from "react-i18next";
import { EntityLink, WHOLE_ENTITY_NAME } from "../shared/EntityLink";
import { PageHeader } from "../shared/PageHeader";
import { loadErrorFromThrown, type LoadError } from "../shared/states/loadError";
import { LoadErrorState } from "../shared/states/LoadErrorState";
import "../../lib/i18n";
import { useHashState } from "../../lib/useHashState";
import { parseHashGrammar, writeHashKeys } from "../../lib/hashParams";
import { replaceUrl } from "../../lib/replaceUrl";
import { keepHashAcrossOrgSwitch } from "../../lib/orgSwitch";
import { usePrinting } from "../../hooks/usePrinting";
import { FilterBar } from "../shared/filter";
import { NoMatchState } from "../shared/states/NoMatchState";
import { FleetPostureDrillDown } from "./FleetPostureDrillDown";
import { FleetPostureRemoteAccess } from "./FleetPostureRemoteAccess";
import { FleetPostureScanList } from "./FleetPostureScanList";
import { clearPostureListHash, postureStatusLabel, type PostureScanSet } from "./fleetPostureList";
import {
  STATUS_BADGE,
  competesWithBreeze,
  isCategoryKey,
  noneDetectedIsRisk,
  type CategoryKey,
} from "../../lib/postureCategories";

// ── Types (mirror GET /devices/management-posture/summary) ───────────

type ProductRow = {
  product: string;
  status: string;
  deviceCount: number;
  freshDeviceCount: number;
};

type OrgSummary = {
  orgId: string;
  totalDevices: number;
  neverScanned: number;
  stale: number;
  scannedNoneDetected: number;
  detectedDevices: number;
  freshDetectedDevices: number;
  products: ProductRow[];
};

type Summary = {
  category: CategoryKey;
  stalenessDays: number;
  totals: {
    totalDevices: number;
    neverScanned: number;
    stale: number;
    scannedNoneDetected: number;
    detectedDevices: number;
    freshDetectedDevices: number;
  };
  orgs: OrgSummary[];
};

// ── Constants (same conventions as DeviceManagementTab) ──────────────

const CATEGORY_ORDER: CategoryKey[] = [
  "rmm",
  "remoteAccess",
  "mdm",
  "endpointSecurity",
  "policyEngine",
  "backup",
  "identityMfa",
  "siem",
  "dnsFiltering",
  "zeroTrustVpn",
  "patchManagement",
];

const WINDOW_OPTIONS = [7, 14, 30, 90];
const DEFAULT_WINDOW = 7;
/** More organizations than this: the tables of the others start closed, and the organizations can be searched. */
const OPEN_AT_FIRST = 10;

/**
 * The list that is open: a set of scans, or one product row as organization,
 * product and detection status. In the address: `open=stale` over every
 * organization, `open=stale,<organization>` while the header names one, or
 * `open=<organization>,<product>,<status>`. One of another organization, as Back
 * after a switch brings it, opens nothing: its filters are of that one.
 */
type OpenList = readonly string[];
const isOpen = (open: OpenList | undefined, list: OpenList) =>
  open?.length === list.length && list.every((part, i) => part === open[i]);

function readWindow(hash: string): number | undefined {
  const days = Number(parseHashGrammar(hash, CATEGORY_ORDER).params.window?.[0]);
  return WINDOW_OPTIONS.includes(days) ? days : undefined;
}

const windowKey = (days: number) => ({ window: days === DEFAULT_WINDOW ? null : [String(days)] });

const readSearch = (hash: string) => parseHashGrammar(hash, CATEGORY_ORDER).params.q?.join(",");
const searchKey = (search: string) => ({ q: search.trim() ? [search.trim()] : null });

/** Rewrites the report's own keys of the address in place. */
function writeAddress(owned: Record<string, string[] | null>): void {
  const { pathname, search, hash } = window.location;
  const next = writeHashKeys(hash, owned, CATEGORY_ORDER);
  if (next !== hash) replaceUrl(`${pathname}${search}${next}`);
}

/**
 * Remote-access products that ship as a separately-installed component of a
 * competing RMM and can outlive that RMM's uninstall: ScreenConnect outlives a
 * ConnectWise Automate uninstall; Splashtop outlives Atera and Syncro
 * uninstalls. Deliberately NOT every remote-access detection — flagging an
 * MSP's own sanctioned TeamViewer/AnyDesk on every visit would train users to
 * ignore the banner. The callout says "found", never "orphaned": whether the
 * parent RMM is gone needs a server-side cross-category query (#3244).
 * The agent files ScreenConnect under `rmm` and Splashtop under `remoteAccess`
 * (agent/internal/mgmtdetect/signatures.go), so the box reads both categories.
 */
const SEPARATE_REMOTE_ACCESS = new Set(["ScreenConnect", "Splashtop"]);
const SEPARATE_REMOTE_ACCESS_CATEGORIES: CategoryKey[] = ["rmm", "remoteAccess"];

function statusBadgeClass(status: string): string {
  return STATUS_BADGE[(status as keyof typeof STATUS_BADGE)] ?? STATUS_BADGE.unknown;
}

// ── Main component ───────────────────────────────────────────────────

export default function FleetPostureReport() {
  usePageHistory();
  const { t } = useTranslation("devices");
  const organizations = useOrgStore((s) => s.organizations);
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const opens = useOpensRecords();

  // SSR-safe hash-derived tab state (#2421): starts from the default and
  // adopts the hash pre-paint. The category is the hash's tab: the drill-down
  // list writes its own `posture.*` keys after it. isCategoryKey does an
  // own-property check — a plain `in` check would also match
  // inherited keys like '#toString' and wedge the page on an invalid category.
  const [category, setCategory] = useHashState<CategoryKey>("rmm", (raw) => {
    const tab = parseHashGrammar(raw, CATEGORY_ORDER).tab;
    return tab !== null && isCategoryKey(tab) ? tab : undefined;
  });
  // #14316: a header org switch re-renders this page in place. Keep the category
  // tab and the window (same meaning in every org); never the opened list and its
  // `posture.*` keys, which belong to the org being left. Read at switch time.
  useEffect(() => keepHashAcrossOrgSwitch(() => {
    const tab = parseHashGrammar(window.location.hash, CATEGORY_ORDER).tab;
    const kept = tab !== null && isCategoryKey(tab) ? tab : "";
    return writeHashKeys(kept, windowKey(readWindow(window.location.hash) ?? DEFAULT_WINDOW), CATEGORY_ORDER) || null;
  }), []);
  const [stalenessDays, setStalenessDays] = useHashState<number>(DEFAULT_WINDOW, readWindow);
  const [summary, setSummary] = useState<Summary>();
  const [boxSummaries, setBoxSummaries] = useState<Summary[]>([]);
  const [raUnavailable, setRaUnavailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [openList, setOpenListState] = useHashState<OpenList | undefined>(
    undefined,
    (raw) => parseHashGrammar(raw, CATEGORY_ORDER).params.open,
  );
  // Each drill-down is its own list: opening, switching or closing one drops
  // the previous list's filter, sort and page from the URL.
  const setOpenList = (next: OpenList | undefined) => {
    clearPostureListHash();
    writeAddress({ open: next ? [...next] : null });
    setOpenListState(next);
  };
  const printing = usePrinting();
  const [orgSearch, setOrgSearchState] = useHashState<string>("", readSearch);
  const setOrgSearch = (next: string) => {
    writeAddress(searchKey(next));
    setOrgSearchState(next);
  };
  // What the person opened or closed; the others follow their place in the list.
  const [sectionChoice, setSectionChoice] = useState<Record<string, boolean>>({});
  const chooseSection = (orgId: string, open: boolean) => setSectionChoice((prev) => ({ ...prev, [orgId]: open }));
  const [openedProducts, setOpenedProducts] = useState<ReadonlySet<string>>(new Set());
  // Out-of-order guard: rapid category/window switches fire overlapping
  // fetches; only the latest request may commit state, otherwise a slower
  // older response would render under the newer selection.
  const requestSeq = useRef(0);

  const orgNames = new Map(organizations.map((o) => [o.id, o.name]));
  const nameOf = (orgId: string) => orgNames.get(orgId) ?? orgId;

  const fetchSummary = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    try {
      const query = (cat: CategoryKey) =>
        `/devices/management-posture/summary?category=${cat}&stalenessDays=${stalenessDays}`;
      // The remote-access callout is best-effort; the main report
      // must not fail because of it — so its rejection is swallowed here and
      // surfaced as an explicit "findings unavailable" note instead.
      const readForBox = async (cat: CategoryKey): Promise<Summary | undefined> => {
        try {
          const response = await fetchWithAuth(query(cat));
          return response.ok ? (await response.json()).data : undefined;
        } catch {
          return undefined;
        }
      };
      // The remote-access view lists these products itself and has no box. The
      // view that is open is not read a second time.
      const boxCategories = category === "remoteAccess" ? [] : SEPARATE_REMOTE_ACCESS_CATEGORIES;
      const [main, ...others] = await Promise.all([
        fetchWithAuth(query(category)),
        ...boxCategories.filter((cat) => cat !== category).map(readForBox),
      ]);
      if (seq !== requestSeq.current) return;
      throwIfNotOk(main);
      const mainData = (await main.json()).data;
      if (seq !== requestSeq.current) return;
      setSummary(mainData);
      const read = others.filter((other) => other !== undefined);
      setBoxSummaries(boxCategories.includes(category) ? [mainData, ...read] : read);
      // Missing security findings must be visible, not silent — this report
      // is the only place these agents surface.
      setRaUnavailable(read.length < others.length);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setError(loadErrorFromThrown(err));
      setSummary(undefined);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [category, stalenessDays, currentOrgId]);

  useEffect(() => {
    fetchSummary();
  }, [fetchSummary]);

  const selectCategory = (next: CategoryKey) => {
    setCategory(next);
    setOpenListState(undefined);
    // A step of its own: Back returns to the former category with its opened list.
    window.location.hash = writeHashKeys(next, { ...windowKey(stalenessDays), ...searchKey(orgSearch) }, CATEGORY_ORDER);
  };

  const selectWindow = (next: number) => {
    // The opened list was counted with the former window.
    setOpenList(undefined);
    writeAddress(windowKey(next));
    setStalenessDays(next);
  };

  const categoryLabel = (key: CategoryKey) => t(/* i18n-dynamic */ `fleetPosture.categories.${key}`);

  const exportCsv = () => {
    if (!summary) return;
    const header = [
      t("common:labels.organization"),
      t("fleetPosture.labelCategory"),
      t("fleetPosture.csvMetric"),
      t("fleetPosture.colDetectionStatus"),
      t("fleetPosture.colDevices"),
      t("fleetPosture.csvFresh", { days: summary.stalenessDays }),
    ];
    const name = categoryLabel(summary.category);
    const rows: (string | number)[][] = [];
    for (const org of summary.orgs) {
      const orgName = orgNames.get(org.orgId) ?? org.orgId;
      rows.push([orgName, name, t("fleetPosture.totalDevices"), "", org.totalDevices, ""]);
      rows.push([orgName, name, t("fleetPosture.neverScanned"), "", org.neverScanned, ""]);
      rows.push([orgName, name, t("fleetPosture.stale"), "", org.stale, ""]);
      rows.push([orgName, name, t("fleetPosture.cleanFresh"), "", org.scannedNoneDetected, ""]);
      rows.push([orgName, name, t("fleetPosture.productDetected"), "", org.detectedDevices, org.freshDetectedDevices]);
      for (const p of org.products) {
        rows.push([orgName, name, p.product, postureStatusLabel(t, p.status), p.deviceCount, p.freshDeviceCount]);
      }
    }
    const csv = toCsv(header, rows);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    downloadBlob(blob, `fleet-posture-${summary.category}-${new Date().toISOString().slice(0, 10)}.csv`);
  };

  const foundRemoteAccess =
    boxSummaries.flatMap((s) => s.orgs.flatMap((o) =>
      o.products
        .filter((p) => SEPARATE_REMOTE_ACCESS.has(p.product))
        .map((p) => ({ orgId: o.orgId, orgName: nameOf(o.orgId), category: s.category, ...p }))
    ));

  // By name here; the downloaded file keeps the order of the answer.
  const orgsByName = [...(summary?.orgs ?? [])].sort(
    (a, b) => nameOf(a.orgId).localeCompare(nameOf(b.orgId)) || a.orgId.localeCompare(b.orgId),
  );
  const manyOrgs = orgsByName.length > OPEN_AT_FIRST;
  const wanted = manyOrgs ? orgSearch.trim().toLocaleLowerCase() : "";
  const shownOrgs = wanted ? orgsByName.filter((o) => nameOf(o.orgId).toLocaleLowerCase().includes(wanted)) : orgsByName;

  const competing = competesWithBreeze(category);
  const noneIsRisk = noneDetectedIsRisk(category);
  // Back can name a list of another category or window before its counts are read.
  const shownList =
    summary?.category === category && summary.stalenessDays === stalenessDays ? openList : undefined;
  // The scan lists share the drill-down's hash keys, so only one of them is open.
  const scanList = (set: PostureScanSet): OpenList => (currentOrgId ? [set, currentOrgId] : [set]);
  const toggleScanSet = (set: PostureScanSet) => setOpenList(openScanSet === set ? undefined : scanList(set));
  const openScanSet = (["neverScanned", "stale"] as const).find(
    (set) => isOpen(shownList, scanList(set)) && (summary?.totals[set] ?? 0) > 0,
  );
  const unknownCaveat = (unknown: number) =>
    competing ? t("fleetPosture.zeroCaveat", { unknown }) : t("fleetPosture.unknownCaveat", { unknown });

  return (
    <div className="space-y-4" data-testid="fleet-posture-report">
      <PageHeader
        title={t("fleetPosture.title")}
        description={competing ? t("fleetPosture.subtitle") : t("fleetPosture.subtitleDetected")}
        actions={<>
          <label className="text-sm text-muted-foreground" htmlFor="posture-category">
            {t("fleetPosture.labelCategory")}
          </label>
          <select
            id="posture-category"
            value={category}
            onChange={(e) => selectCategory(e.target.value as CategoryKey)}
            className="rounded-md border border-border bg-background px-2 py-1.5 text-sm"
            data-testid="posture-category-select"
          >
            {CATEGORY_ORDER.map((c) => (
              <option key={c} value={c}>
                {categoryLabel(c)}
              </option>
            ))}
          </select>
          <label className="text-sm text-muted-foreground" htmlFor="posture-window">
            {t("fleetPosture.labelWindow")}
          </label>
          <select
            id="posture-window"
            value={stalenessDays}
            onChange={(e) => selectWindow(Number(e.target.value))}
            className="rounded-md border border-border bg-background px-2 py-1.5 text-sm"
            data-testid="posture-window-select"
          >
            {WINDOW_OPTIONS.map((d) => (
              <option key={d} value={d}>
                {t("fleetPosture.windowDays", { count: d })}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={fetchSummary}
            className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted"
            data-testid="posture-refresh"
          >
            <RefreshCw className="h-4 w-4" />
            {t("fleetPosture.refresh")}
          </button>
          <button
            type="button"
            onClick={exportCsv}
            disabled={loading || !summary}
            title={loading ? t("fleetPosture.exportLoading") : !summary ? t("fleetPosture.exportNothing") : undefined}
            className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
            data-testid="posture-export-csv"
          >
            <Download className="h-4 w-4" />
            {t("fleetPosture.exportCsv")}
          </button>
        </>}
      />

      {loading && (
        <div className="flex items-center gap-2 py-10 text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin" />
          {t("fleetPosture.loading")}
        </div>
      )}

      {error && !loading && (
        <LoadErrorState
          error={error}
          title={t("fleetPosture.loadFailed")}
          onRetry={() => void fetchSummary()}
          testId="posture-error"
        />
      )}

      {summary && !loading && !error && (
        <>
          {/* Coverage denominators — posture age is part of the answer. A zero
              detection count is only meaningful next to these. */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5" data-testid="posture-totals">
            <StatCard
              label={t("fleetPosture.totalDevices")}
              value={summary.totals.totalDevices}
            />
            <StatCard
              testId="posture-total-detected"
              label={competing ? t("fleetPosture.detected") : t("fleetPosture.productDetected")}
              value={summary.totals.detectedDevices}
              hint={t("fleetPosture.freshOf", {
                fresh: summary.totals.freshDetectedDevices,
                total: summary.totals.detectedDevices,
              })}
            />
            <StatCard
              testId="posture-total-none-detected"
              label={t("fleetPosture.cleanFresh")}
              value={summary.totals.scannedNoneDetected}
              tone={noneIsRisk && summary.totals.scannedNoneDetected > 0 ? "warn" : undefined}
              hint={
                noneIsRisk && summary.totals.scannedNoneDetected > 0
                  ? t("fleetPosture.noneDetectedHint")
                  : undefined
              }
            />
            <StatCard
              testId="posture-total-stale"
              open={openScanSet === "stale"}
              onOpen={summary.totals.stale > 0 ? () => toggleScanSet("stale") : undefined}
              label={t("fleetPosture.stale")}
              value={summary.totals.stale}
              tone={summary.totals.stale > 0 ? "warn" : undefined}
              hint={summary.totals.stale > 0 ? t("fleetPosture.staleHint") : undefined}
            />
            <StatCard
              testId="posture-total-never-scanned"
              open={openScanSet === "neverScanned"}
              onOpen={summary.totals.neverScanned > 0 ? () => toggleScanSet("neverScanned") : undefined}
              label={t("fleetPosture.neverScanned")}
              value={summary.totals.neverScanned}
              tone={summary.totals.neverScanned > 0 ? "warn" : undefined}
              hint={
                summary.totals.neverScanned === 0
                  ? undefined
                  : competing
                    ? t("fleetPosture.neverScannedHint")
                    : t("fleetPosture.neverScannedNeutralHint")
              }
            />
          </div>

          {openScanSet && (
            <FleetPostureScanList
              key={openScanSet}
              set={openScanSet}
              category={summary.category}
              stalenessDays={summary.stalenessDays}
              orgId={currentOrgId}
            />
          )}

          {/* Never render a bare zero: 0 detections with unknown devices is a
              different fact from 0 with everything fresh. */}
          {summary.totals.detectedDevices === 0 &&
            (summary.totals.neverScanned > 0 || summary.totals.stale > 0) && (
              <div
                className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
                data-testid="posture-zero-caveat"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                <span>
                  {unknownCaveat(summary.totals.neverScanned + summary.totals.stale)}
                </span>
              </div>
            )}

          {raUnavailable && (
            <p className="text-xs text-muted-foreground" data-testid="posture-orphan-unavailable">
              {t("fleetPosture.securityUnavailable")}
            </p>
          )}

          {foundRemoteAccess.length > 0 && category !== "remoteAccess" && (
            <FleetPostureRemoteAccess found={foundRemoteAccess} linkOrgs={opens.org} opened={openedProducts} onOpenedChange={setOpenedProducts} />
          )}

          {manyOrgs && (
            <div className="flex flex-wrap items-center gap-3">
              {/* Without the names there is nothing to search. */}
              {(organizations.length > 0 || orgSearch !== "") && <FilterBar
                state={{
                  filter: null,
                  setFilter: () => {},
                  search: orgSearch,
                  setSearch: setOrgSearch,
                  clearFilters: () => setOrgSearch(""),
                  unreadable: false,
                }}
                fields={[]}
                search={{ scope: t("fleetPosture.searchOrgs") }}
                testId="posture-org-filter"
              />}
              {/* Always there, so that a change in it is read out; on paper it says that not all are listed. */}
              <p role="status" className="text-sm text-muted-foreground" data-testid="posture-org-count">
                {wanted && t("fleetPosture.orgsFound", { shown: formatNumber(shownOrgs.length), total: formatNumber(orgsByName.length) })}
              </p>
            </div>
          )}
          {wanted && shownOrgs.length === 0 && (
            <NoMatchState
              object={t("common:stateParts.objects.organizations")}
              onClearFilters={() => setOrgSearch("")}
              testId="posture-org-no-match"
            />
          )}

          {shownOrgs.map((org, index) => {
            const sectionOpen =
              printing || !manyOrgs || (sectionChoice[org.orgId] ?? (index < OPEN_AT_FIRST || shownList?.[0] === org.orgId));
            return (
            <div key={org.orgId} className="rounded-md border border-border" data-testid="posture-org-section">
              <div className={`flex flex-wrap items-center justify-between gap-2 p-3 ${sectionOpen ? "border-b border-border" : ""}`}>
                <div className="flex min-w-0 items-center gap-1">
                  {manyOrgs && (
                    <button
                      type="button"
                      onClick={() => chooseSection(org.orgId, !sectionOpen)}
                      aria-expanded={sectionOpen}
                      aria-label={t("fleetPosture.orgProducts", { name: nameOf(org.orgId) })}
                      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid="posture-org-toggle"
                    >
                      {sectionOpen ? <ChevronDown aria-hidden="true" className="h-4 w-4" /> : <ChevronRight aria-hidden="true" className="h-4 w-4" />}
                    </button>
                  )}
                  <h2 className="min-w-0 font-medium">
                    <EntityLink kind="org" id={opens.org ? org.orgId : ""} name={nameOf(org.orgId)} className={WHOLE_ENTITY_NAME} />
                  </h2>
                </div>
                {/* Per-org migration progress. The three non-enrolled chips
                    PARTITION the fleet (fresh-detected + fresh-clean +
                    unknown == total): the raw coverage buckets overlap on
                    stale devices (a stale-clean scan is NOT "verified
                    clean"), so both/Breeze-only are derived from the fresh
                    counts only and every stale device counts as unknown. */}
                <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
                  <span data-testid="posture-progress-enrolled">
                    {t("fleetPosture.progressEnrolled", { count: org.totalDevices })}
                  </span>
                  <span data-testid="posture-progress-both">
                    {competing
                      ? t("fleetPosture.progressBoth", { count: org.freshDetectedDevices })
                      : t("fleetPosture.progressDetected", { count: org.freshDetectedDevices })}
                  </span>
                  <span
                    className={noneIsRisk && freshNoneDetected(org) > 0 ? "text-amber-600" : undefined}
                    data-testid="posture-progress-breeze-only"
                  >
                    {competing
                      ? t("fleetPosture.progressBreezeOnly", { count: freshNoneDetected(org) })
                      : t("fleetPosture.progressNoneDetected", { count: freshNoneDetected(org) })}
                  </span>
                  <span
                    className={org.neverScanned + org.stale > 0 ? "text-amber-600" : undefined}
                    data-testid="posture-progress-unknown"
                  >
                    {t("fleetPosture.progressUnknown", { count: org.neverScanned + org.stale })}
                  </span>
                </div>
              </div>
              {!sectionOpen ? null : org.products.length === 0 ? (
                <p className="p-3 text-sm text-muted-foreground" data-testid="posture-org-empty">
                  {t("fleetPosture.noDetections", { category: categoryLabel(summary.category) })}{" "}
                  {org.neverScanned + org.stale > 0 &&
                    unknownCaveat(org.neverScanned + org.stale)}
                </p>
              ) : (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-muted-foreground">
                      <th className="p-3 font-medium">{t("fleetPosture.colProduct")}</th>
                      <th className="p-3 font-medium">{t("fleetPosture.colDetectionStatus")}</th>
                      <th className="p-3 font-medium">{t("fleetPosture.colDevices")}</th>
                      <th className="p-3 font-medium">{t("fleetPosture.colFresh")}</th>
                      <th className="p-3" />
                    </tr>
                  </thead>
                  <tbody>
                    {org.products.map((p) => {
                      const list: OpenList = [org.orgId, p.product, p.status];
                      const open = isOpen(shownList, list);
                      return (
                        <FragmentRow
                          key={list.join("|")}
                          isOpen={open}
                          onToggle={() => {
                            // Closing the list does not close the organization around it.
                            chooseSection(org.orgId, true);
                            setOpenList(open ? undefined : list);
                          }}
                          product={p}
                          category={summary.category}
                          orgId={org.orgId}
                        />
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
            );
          })}
        </>
      )}
    </div>
  );
}

/** Devices with a fresh scan that found nothing: neither unknown nor detected. */
function freshNoneDetected(org: OrgSummary): number {
  return org.totalDevices - org.neverScanned - org.stale - org.freshDetectedDevices;
}

function StatCard({
  label,
  value,
  hint,
  tone,
  testId,
  open,
  onOpen,
}: {
  label: string;
  value: number;
  hint?: string;
  tone?: "warn";
  testId?: string;
  open?: boolean;
  /** Opens (and closes) the list of the devices this card counts. */
  onOpen?: () => void;
}) {
  const className = `rounded-md border p-3 ${
    tone === "warn" ? "border-amber-500/40 bg-amber-500/10" : "border-border"
  }`;
  const content = (
    <>
      <span className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        {label}
        {onOpen &&
          (open ? (
            <ChevronDown aria-hidden="true" className="h-4 w-4" />
          ) : (
            <ChevronRight aria-hidden="true" className="h-4 w-4" />
          ))}
      </span>
      <span className="block text-xl font-semibold">{value}</span>
      {hint && <span className="mt-0.5 block text-xs text-muted-foreground">{hint}</span>}
    </>
  );
  if (!onOpen) {
    return (
      <div className={className} data-testid={testId}>
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      data-print="keep"
      onClick={onOpen}
      aria-expanded={open === true}
      className={`${className} text-left hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
      data-testid={testId}
    >
      {content}
    </button>
  );
}

function FragmentRow({
  isOpen,
  onToggle,
  product,
  category,
  orgId,
}: {
  isOpen: boolean;
  onToggle: () => void;
  product: ProductRow;
  category: CategoryKey;
  orgId: string;
}) {
  const { t } = useTranslation("devices");
  return (
    <>
      <tr
        className="cursor-pointer border-t border-border/60 hover:bg-muted/40"
        onClick={onToggle}
        data-testid="posture-product-row"
      >
        <td className="p-3 font-medium">
          {/* The way in without a mouse; the row stays the larger target for one. */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
            aria-expanded={isOpen}
            className="rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {product.product}
          </button>
        </td>
        <td className="p-3">
          <span className={`rounded border px-1.5 py-0.5 text-xs ${statusBadgeClass(product.status)}`}>
            {postureStatusLabel(t, product.status)}
          </span>
        </td>
        <td className="p-3">{product.deviceCount}</td>
        <td className="p-3">
          {/* Posture age next to every count — a count with 0 fresh scans is
              not evidence the product is still (or no longer) there. */}
          <span className={product.freshDeviceCount < product.deviceCount ? "text-amber-600" : undefined}>
            {t("fleetPosture.freshOf", {
              fresh: product.freshDeviceCount,
              total: product.deviceCount,
            })}
          </span>
        </td>
        <td className="p-3 text-right text-muted-foreground">
          {isOpen ? (
            <ChevronDown aria-hidden="true" className="ml-auto h-4 w-4" />
          ) : (
            <ChevronRight aria-hidden="true" className="ml-auto h-4 w-4" />
          )}
        </td>
      </tr>
      {isOpen && (
        <tr>
          <td colSpan={5} className="p-0">
            {/* The list takes the width of the table and scrolls in itself; it does not widen the table. */}
            <div className="w-0 min-w-full">
              <FleetPostureDrillDown
                category={category}
                product={product.product}
                status={product.status}
                orgId={orgId}
              />
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
