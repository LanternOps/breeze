import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { Download, DraftingCompass, FileText, Loader2, Play, Power, RotateCcw } from "lucide-react";
import { FLEET_DESIGNER_ENABLE_ERROR_CODES, type FleetDesignOutcome, type FleetDesignReportSummary, type FleetDesignLedgerItem, type FleetDesignRollbackResult, type FleetDesignerSetup } from "@breeze/shared";
import { useOrgStore } from "../../stores/orgStore";
import { fetchWithAuth } from "../../stores/auth";
import { fetchAllSites } from "@/lib/fetchAllSites";
import { showToast } from "../shared/Toast";
import { ActionError, runAction } from "@/lib/runAction";
import { useHashState } from "@/lib/useHashState";
import { usePermissions } from "@/lib/permissions";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { PageHeader } from "../shared/PageHeader";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { EmptyState } from "../shared/EmptyState";
import HashLink from "../shared/HashLink";
import ReadFailed from "../shared/ReadFailed";
import { ErrorState } from "../shared/states/ErrorState";
import { LoadingState } from "../shared/states/LoadingState";
import { StateRegion } from "../shared/states/StateRegion";
import { exportReport, getBrowserTimezone } from "../reports/reportExport";
import FleetDesignViewer from "./FleetDesignViewer";
import DriftPanel from "./DriftPanel";
import ApplyDrawer from "./ApplyDrawer";
import { DesignProblemList } from "./designItems";
import { useDesignSelection } from "./useDesignSelection";
import {
  enableDesigner,
  fileAsDocument,
  getDesign,
  getDesignerSetup,
  listApplied,
  listDesigns,
  rollback,
  startDesignRun,
  type FleetDesignDetail,
  type FleetDesignFiledDocument,
  type FleetDesignListItem,
} from "@/lib/api/fleetDesign";
import { useStableT } from '@/lib/i18n/useStableT';

/**
 * Fleet Designer W03 (#5653) — the Fleet Design page: an org (+ optional
 * site) picker, the org's stored designs, and — once one is selected — the
 * eight-section viewer, the apply drawer, and rollback. See the wave plan's
 * Task 8 for the full behaviour contract.
 */
const SPECIFIC_SKIP_REASONS = new Set([
  "no_designer_agent",
  "mode_off",
  "kill_switch_off",
  "agent_disabled",
  "no_effective_agent",
  "org_budget_exceeded",
  "agent_daily_budget_exceeded",
  "max_concurrent_design_runs",
  "design_rate",
  "duplicate",
]);

/** `POST /ai/fleet-design/designer/enable` refusals with their own copy —
 *  the shared list, so a code added on the API side is a type-level
 *  reminder that `page.designerSetup.errors.*` needs a key for it. */
const ENABLE_ERROR_CODES: ReadonlySet<string> = new Set(FLEET_DESIGNER_ENABLE_ERROR_CODES);

function toCamelCase(reason: string): string {
  return reason.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

function startSkipLabel(t: (key: string, opts?: Record<string, unknown>) => string, reason: string): string {
  return SPECIFIC_SKIP_REASONS.has(reason)
    ? t(/* i18n-dynamic */ `page.startSkipped.${toCamelCase(reason)}`)
    : t("page.startSkipped.generic", { reason });
}

/** `#<reportRunId>&orgId=<id>`; links from before the organization was named hold the id alone. */
function parseRunIdHash(hash: string): string | undefined {
  return hash.split("&")[0] || undefined;
}

function designHash(reportRunId: string, orgId: string | null): string {
  return orgId ? `${reportRunId}&orgId=${encodeURIComponent(orgId)}` : reportRunId;
}

/** Statuses from `GET /ai/agents/runs/:runId` that mean the design run will
 *  never change again — matches AiRunCard's terminal set for the subset of
 *  statuses a designer run can reach. */
const TERMINAL_DESIGN_RUN_STATUSES = new Set(["completed", "failed", "cancelled", "expired", "skipped", "blocked"]);

/** A Fleet Design run takes ~3 minutes end to end. The page has no other
 *  progress signal once the 202 lands, so poll for completion rather than
 *  leaving the click looking like it did nothing (paper cut 23). */
const DESIGN_RUN_POLL_INTERVAL_MS = 5_000;

const NO_LEDGER: FleetDesignLedgerItem[] = [];

export default function FleetDesignPage() {
  const { t } = useTranslation("fleetDesign");
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const organizations = useOrgStore((s) => s.organizations);
  const globalOrgId = useOrgStore((s) => s.currentOrgId);

  const [selectedOrgId, setSelectedOrgId] = useState<string | null>(globalOrgId);
  useEffect(() => {
    if (!selectedOrgId && organizations.length > 0) setSelectedOrgId(globalOrgId ?? organizations[0]!.id);
  }, [organizations, globalOrgId, selectedOrgId]);

  // Kept with the organization it was read for, so another one's designs are
  // never drawn under the organization now chosen.
  const [list, setList] = useState<{ orgId: string; items: FleetDesignListItem[]; truncated: boolean } | null>(null);
  const items = list && list.orgId === selectedOrgId ? list.items : null;
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string>();
  const listSeq = useRef(0);
  // For work that outlives its organization: a Start or Enable answered after
  // another one was chosen says nothing about the one on screen.
  const selectedOrgRef = useRef(selectedOrgId);
  selectedOrgRef.current = selectedOrgId;

  // Kept with its organization for the same reason; `null` rows = the read failed.
  const [siteRead, setSiteRead] = useState<{ orgId: string; rows: Array<{ id: string; name: string }> | null } | null>(null);
  const currentSites = siteRead && siteRead.orgId === selectedOrgId ? siteRead : null;
  const sites = currentSites?.rows ?? [];
  const [chosenSiteId, setSiteId] = useState("");
  const siteId = sites.some((s) => s.id === chosenSiteId) ? chosenSiteId : "";
  const [starting, setStarting] = useState(false);
  const [startSkipReason, setStartSkipReason] = useState<string>();
  // The agent-run id a just-started design run is polling under. Set from the
  // 202 body and cleared once the run reaches a terminal status.
  const [runningRunId, setRunningRunId] = useState<string | null>(null);
  /** The started run that ended without a design. */
  const [failedRunId, setFailedRunId] = useState<string | null>(null);
  // #6214: whether a designer agent is there to run at all. Loaded up front
  // so the page says "Enable Fleet Designer" BEFORE the first click dead-ends
  // on a skip reason, and again after every enable / declined start.
  const [setup, setSetup] = useState<FleetDesignerSetup | null>(null);
  const [enabling, setEnabling] = useState(false);
  const { can } = usePermissions();
  const canWriteAgents = can("ai_agents", "write");

  const [selectedRunId, setSelectedRunId] = useHashState<string | undefined>(undefined, parseRunIdHash);
  /** Is this design still the open one? A rollback or an apply can be answered after it was left. */
  const openDesignRef = useRef({ orgId: selectedOrgId, runId: selectedRunId });
  openDesignRef.current = { orgId: selectedOrgId, runId: selectedRunId };
  const isStillOpen = (runId: string) =>
    openDesignRef.current.runId === runId && openDesignRef.current.orgId === selectedOrgId;
  // Kept with its run: while another design loads, or after it failed, nothing of the former one is drawn.
  const [design, setDesign] = useState<{ runId: string; detail: FleetDesignDetail; ledger: FleetDesignLedgerItem[] } | null>(null);
  const shownDesign = design && design.runId === selectedRunId ? design : null;
  const detail = shownDesign?.detail ?? null;
  const ledger = shownDesign?.ledger ?? NO_LEDGER;
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string>();
  const [downloading, setDownloading] = useState(false);
  const [filing, setFiling] = useState(false);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackResult, setRollbackResult] = useState<FleetDesignRollbackResult | null>(null);

  const appliedRefs = useMemo(
    () => new Set(ledger.filter((i) => i.status === "applied").map((i) => i.itemRef)),
    [ledger],
  );
  const selection = useDesignSelection(appliedRefs);

  const loadList = useCallback(async () => {
    if (!selectedOrgId || selectedOrgRef.current !== selectedOrgId) return;
    const seq = ++listSeq.current;
    setListLoading(true);
    setListError(undefined);
    try {
      const read = await listDesigns(selectedOrgId);
      // A late answer belongs to another organization or an older read.
      if (seq === listSeq.current) setList({ orgId: selectedOrgId, ...read });
    } catch {
      if (seq === listSeq.current) setListError(stableT("page.loadError"));
    } finally {
      if (seq === listSeq.current) setListLoading(false);
    }
  }, [selectedOrgId, stableT]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  // Best-effort like the site list: a failed probe hides the banner rather
  // than blocking the page — the start button still reports the skip reason.
  const loadSetup = useCallback(async () => {
    if (!selectedOrgId) {
      setSetup(null);
      return;
    }
    let read: FleetDesignerSetup | null = null;
    try {
      read = await getDesignerSetup(selectedOrgId);
    } catch {
      // Best-effort, see above.
    }
    if (selectedOrgRef.current === selectedOrgId) setSetup(read);
  }, [selectedOrgId]);

  useEffect(() => {
    void loadSetup();
  }, [loadSetup]);

  // Poll the just-started design run until it lands, so "Start a Fleet
  // Design" doesn't look like a no-op for the ~3 minutes it actually takes
  // (paper cut 23). Reuses the same agent-run status route the chat run card
  // polls (`GET /ai/agents/runs/:runId`).
  useEffect(() => {
    if (!runningRunId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      if (stopped) return;
      try {
        const res = await fetchWithAuth(`/ai/agents/runs/${runningRunId}`);
        if (res.ok) {
          const body = (await res.json().catch(() => null)) as { data?: { status?: string } } | null;
          const status = body?.data?.status;
          if (status && TERMINAL_DESIGN_RUN_STATUSES.has(status)) {
            if (!stopped) {
              setRunningRunId(null);
              if (status !== "completed") setFailedRunId(runningRunId);
              void loadList();
            }
            return;
          }
        }
      } catch {
        // Transient — the next tick retries rather than freezing the row.
      }
      if (!stopped) timer = setTimeout(() => void tick(), DESIGN_RUN_POLL_INTERVAL_MS);
    };

    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [runningRunId, loadList]);

  const handleEnable = async () => {
    if (!selectedOrgId) return;
    setEnabling(true);
    try {
      await runAction<{ data: FleetDesignerSetup }>({
        request: () => enableDesigner(selectedOrgId),
        errorFallback: t("page.designerSetup.enableError"),
        friendly: (code) =>
          ENABLE_ERROR_CODES.has(code)
            ? t(/* i18n-dynamic */ `page.designerSetup.errors.${toCamelCase(code)}`)
            : undefined,
        successMessage: t("page.designerSetup.enableSuccess"),
        parseSuccess: (d) => d as { data: FleetDesignerSetup },
      });
      setStartSkipReason(undefined);
    } catch {
      // runAction already toasted the failure (a 403/409/422 from the enable
      // route is a labelled refusal, not a crash); the banner stays.
    } finally {
      setEnabling(false);
      void loadSetup();
    }
  };

  // The optional scope selector. A failure is said beside it, not as a page
  // error: a design of all sites can still be started.
  const loadSites = useCallback(async () => {
    if (!selectedOrgId) return;
    let rows: Array<{ id: string; name: string }> | null = null;
    try {
      const read = await fetchAllSites<{ id: string; name: string }>(`/orgs/sites?organizationId=${encodeURIComponent(selectedOrgId)}`);
      rows = read.map((s) => ({ id: s.id, name: s.name }));
    } catch {
      // `null` rows, see above.
    }
    if (selectedOrgRef.current === selectedOrgId) setSiteRead({ orgId: selectedOrgId, rows });
  }, [selectedOrgId]);

  useEffect(() => {
    setSiteId("");
    void loadSites();
  }, [loadSites]);

  const orgShownRef = useRef(selectedOrgId);
  /** Move the page to the organization of the open design, which stays open. */
  const showOrgOfDesign = (orgId: string) => {
    if (!orgId || selectedOrgRef.current === orgId) return;
    orgShownRef.current = orgId;
    setRunningRunId(null);
    setFailedRunId(null);
    setStartSkipReason(undefined);
    setSelectedOrgId(orgId);
  };

  const detailSeq = useRef(0);
  /** The design on the screen, or null. */
  const detailShownRef = useRef<string | null>(null);
  const loadDetail = useCallback(
    async (reportRunId: string) => {
      const seq = ++detailSeq.current;
      setDetailLoading(true);
      setDetailError(undefined);
      selection.clear();
      try {
        const [d, l] = await Promise.all([getDesign(reportRunId), listApplied(reportRunId)]);
        if (seq !== detailSeq.current) return;
        setDesign({ runId: reportRunId, detail: d, ledger: l });
        detailShownRef.current = reportRunId;
        // The design decides: a link can open one of another organization.
        showOrgOfDesign(d.orgId);
      } catch {
        if (seq !== detailSeq.current) return;
        // Read again (after an apply or a rollback, say), the design stays, and with
        // it what that action left undone.
        if (detailShownRef.current === reportRunId) {
          setDetailError(t("page.detailStale"));
          return;
        }
        detailShownRef.current = null;
        setDesign(null);
        setDetailError(t("page.detailLoadError"));
      } finally {
        if (seq === detailSeq.current) setDetailLoading(false);
      }
      // selection.clear is stable across renders (useCallback with no deps);
      // omitting it here avoids re-running this loader every time selection
      // itself changes (it would, since toggle recreates the selected Set).
    },
    [t],
  );

  // Another organization is chosen: the open design and the run being watched
  // are the previous one's.
  useEffect(() => {
    const previous = orgShownRef.current;
    orgShownRef.current = selectedOrgId;
    if (!previous || previous === selectedOrgId) return;
    setRunningRunId(null);
    setFailedRunId(null);
    setStartSkipReason(undefined);
    setDrawerOpen(false);
    setConfirmRollback(false);
    setSelectedRunId(undefined);
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
  }, [selectedOrgId, setSelectedRunId]);

  // A link names its organization: move there without waiting for the design.
  useEffect(() => {
    if (!selectedRunId) return;
    const linked = new URLSearchParams(window.location.hash.split("&").slice(1).join("&")).get("orgId");
    if (linked && organizations.some((org) => org.id === linked)) showOrgOfDesign(linked);
  }, [selectedRunId, organizations]);

  useEffect(() => {
    setConfirmRollback(false);
    setDrawerOpen(false);
    // Not in loadDetail: the page reads the design again right after a rollback,
    // and what that rollback refused must stay readable.
    setRollbackResult(null);
    if (selectedRunId) {
      void loadDetail(selectedRunId);
    } else {
      detailSeq.current += 1; // drop an answer still on its way
      setDetailLoading(false);
      setDetailError(undefined);
      detailShownRef.current = null;
      setDesign(null);
    }
  }, [selectedRunId]);

  const selectRun = (reportRunId: string) => {
    window.location.hash = designHash(reportRunId, selectedOrgId);
    setSelectedRunId(reportRunId);
  };

  const handleStart = async () => {
    if (!selectedOrgId) return;
    setStarting(true);
    setStartSkipReason(undefined);
    setFailedRunId(null);
    try {
      const data = await runAction<{ runId?: string }>({
        request: () => startDesignRun(selectedOrgId, siteId || undefined),
        errorFallback: t("page.startError"),
        successMessage: t("page.startSuccess"),
        parseSuccess: (d) => d as { runId?: string },
      });
      if (selectedOrgRef.current !== selectedOrgId) return;
      if (data.runId) setRunningRunId(data.runId);
      void loadList();
    } catch (err) {
      if (selectedOrgRef.current !== selectedOrgId) return;
      if (err instanceof ActionError && err.body && typeof err.body === "object" && "skipped" in err.body) {
        setStartSkipReason(String((err.body as { skipped: unknown }).skipped));
      } else if (
        err instanceof ActionError &&
        err.status === 404 &&
        (err.body as { error?: unknown } | null)?.error === "no_designer_agent"
      ) {
        // Not a `skipped` body: the run route 404s when no designer agent
        // resolves at all. Same dead end for the user, so same banner slot.
        setStartSkipReason("no_designer_agent");
      }
      void loadSetup();
    } finally {
      setStarting(false);
    }
  };

  const handleHeaderRollback = async () => {
    if (!selectedRunId) return;
    setRollingBack(true);
    try {
      const data = await runAction<FleetDesignRollbackResult>({
        request: () => rollback(selectedRunId),
        errorFallback: t("errors.genericRollback"),
        successMessage: (d) => t("result.rollbackDone", { count: d.rolledBack.length }),
        parseSuccess: (d) => d as FleetDesignRollbackResult,
      });
      // The Applied column of the list counts what is left of the design.
      if (selectedOrgRef.current === selectedOrgId) void loadList();
      if (!isStillOpen(selectedRunId)) return;
      setRollbackResult(data);
      void loadDetail(selectedRunId);
    } catch {
      // Already toasted by runAction.
    } finally {
      setRollingBack(false);
      setConfirmRollback(false);
    }
  };

  const handleFileAsDocument = async () => {
    if (!selectedRunId) return;
    setFiling(true);
    try {
      await runAction<FleetDesignFiledDocument>({
        request: () => fileAsDocument(selectedRunId),
        errorFallback: t("page.fileAsDocumentError"),
        successMessage: t("page.fileAsDocumentSuccess"),
        parseSuccess: (d) => d as FleetDesignFiledDocument,
      });
    } catch {
      // Already toasted by runAction.
    } finally {
      setFiling(false);
    }
  };

  const handleDownload = async () => {
    if (!selectedRunId) return;
    setDownloading(true);
    try {
      const res = await fetchWithAuth(`/reports/runs/${selectedRunId}/download`);
      if (!res.ok) throw new Error("download_failed");
      const payload = (await res.json()) as { type?: string; data?: { rows?: unknown[]; summary?: FleetDesignReportSummary } };
      await exportReport(payload.data?.rows ?? [], {
        format: "pdf",
        reportType: payload.type ?? "ai_fleet_design",
        timezone: getBrowserTimezone(),
        generatedAt: payload.data?.summary?.fleetDesign?.generatedAt,
        orgName: payload.data?.summary?.fleetDesign?.orgName,
        summary: payload.data?.summary,
      });
    } catch {
      showToast({ type: "error", message: t("page.downloadFailed") });
    } finally {
      setDownloading(false);
    }
  };

  const outcome: FleetDesignOutcome | undefined = detail?.summary.fleetDesign?.outcome;
  const drift = detail?.summary.fleetDesign?.drift ?? null;
  const unavailable = detail?.summary.fleetDesign?.unavailable;
  const evidenceTruncated = detail?.summary.fleetDesign?.evidenceTruncated === true;
  const hasAppliedRows = ledger.some((i) => i.status === "applied");
  // The apply preview carries no confidence field of its own (#D8) — the
  // drawer reads it from the same report data FleetDesignViewer does.
  const functionConfidence: Record<string, number> = {};
  const functionLabels: Record<string, string> = {};
  for (const f of [...(outcome?.sections.functions ?? []), ...(outcome?.sections.unsure.lowConfidenceFunctions ?? [])]) {
    functionConfidence[f.functionKey] = f.confidence;
    if (f.label) functionLabels[f.functionKey] = f.label;
  }

  return (
    <div className="space-y-6" data-testid="fleet-design-page">
      <PageHeader
        testId="fleet-design-header"
        icon={<DraftingCompass className="h-5 w-5" />}
        title={t("page.title")}
        description={t("page.description")}
      />

      <div className="flex flex-wrap items-end gap-3 rounded-lg border bg-card p-4">
        <div>
          <label className="mb-1 block text-xs font-medium text-muted-foreground" htmlFor="fleet-design-org-select">
            {t("page.orgLabel")}
          </label>
          <select
            id="fleet-design-org-select"
            data-testid="fleet-design-org-select"
            value={selectedOrgId ?? ""}
            onChange={(e) => {
              setSelectedOrgId(e.target.value || null);
              window.location.hash = "";
              setSelectedRunId(undefined);
            }}
            className="mt-1 h-9 w-56 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            {organizations.length === 0 && <option value="">{t("page.selectOrgPlaceholder")}</option>}
            {organizations.map((org) => (
              <option key={org.id} value={org.id}>
                {org.name}
              </option>
            ))}
          </select>
        </div>
        {currentSites && currentSites.rows === null && (
          <ReadFailed
            message={t("page.sitesLoadError")}
            onRetry={loadSites}
            testId="fleet-design-sites-error"
            retryTestId="fleet-design-sites-retry"
          />
        )}
        {sites.length > 0 && (
          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground" htmlFor="fleet-design-site-select">
              {t("page.siteLabel")}
            </label>
            <select
              id="fleet-design-site-select"
              data-testid="fleet-design-site-select"
              value={siteId}
              onChange={(e) => setSiteId(e.target.value)}
              className="mt-1 h-9 w-48 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="">{t("page.allSites")}</option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <button
          type="button"
          onClick={() => void handleStart()}
          disabled={starting || !selectedOrgId}
          data-testid="fleet-design-start-button"
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
        >
          <Play className="h-4 w-4" />
          {t("page.startButton")}
        </button>
        {startSkipReason && (
          <p className="w-full text-xs text-amber-700 dark:text-amber-400" data-testid="fleet-design-start-skip-reason">
            {startSkipLabel(t, startSkipReason)}
          </p>
        )}
        {runningRunId && (
          <p
            className="flex w-full items-center gap-1.5 text-xs text-muted-foreground"
            data-testid="fleet-design-running-row"
            role="status"
          >
            <Loader2 className="h-3 w-3 animate-spin" />
            {t("page.running")}
          </p>
        )}
        {failedRunId && (
          <p className="w-full text-xs text-destructive" data-testid="fleet-design-run-failed" role="alert">
            {t("page.runFailed")}{" "}
            <a href={`/ai-agents/runs/${encodeURIComponent(failedRunId)}`} className="font-medium underline hover:text-foreground">
              {t("page.openRun")}
            </a>
          </p>
        )}
      </div>

      {setup && setup.status !== "ready" && (
        <div
          className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-300/60 bg-amber-50 p-3 text-sm dark:border-amber-700/60 dark:bg-amber-950/30"
          role="status"
          data-testid="fleet-design-designer-setup"
          data-status={setup.status}
        >
          <div className="min-w-0 flex-1">
            <p className="font-medium">{t(/* i18n-dynamic */ `page.designerSetup.status.${toCamelCase(setup.status)}`)}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {setup.status === "kill_switch_off"
                ? t("page.designerSetup.killSwitchHint")
                : setup.canEnable && canWriteAgents
                  ? t("page.designerSetup.enableHint")
                  : t("page.designerSetup.askPartnerAdmin")}
            </p>
          </div>
          {setup.canEnable && canWriteAgents && (
            <button
              type="button"
              onClick={() => void handleEnable()}
              disabled={enabling}
              data-testid="fleet-design-enable-button"
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
            >
              <Power className="h-4 w-4" />
              {t("page.designerSetup.enableButton")}
            </button>
          )}
        </div>
      )}

      <StateRegion label={t("page.title")} className="space-y-4">
      {listError && (
        <ErrorState title={listError} onRetry={() => void loadList()} size="sm" testId="fleet-design-list-error" />
      )}
      {listLoading && !items && <LoadingState layout="rows" columns={5} rows={3} testId="fleet-design-list-loading" />}
      {!listLoading && items?.length === 0 && !listError && <EmptyState title={t("page.empty")} />}

      {items && items.length > 0 && (
        <>
        {list?.truncated && (
          <p className="text-sm text-muted-foreground" data-testid="fleet-design-list-truncated">
            {t("page.newestOnly", { count: items.length })}
          </p>
        )}
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-sm" data-testid="fleet-design-list">
            <thead>
              <tr className="border-b text-left text-xs font-medium text-muted-foreground">
                <th className="px-4 py-2">{t("page.listColumns.generated")}</th>
                <th className="px-4 py-2">{t("page.listColumns.functions")}</th>
                <th className="px-4 py-2">{t("page.listColumns.watches")}</th>
                <th className="px-4 py-2">{t("page.listColumns.rules")}</th>
                <th className="px-4 py-2">{t("page.listColumns.applied")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr
                  key={item.reportRunId}
                  data-testid={`fleet-design-list-row-${item.reportRunId}`}
                  onClick={() => selectRun(item.reportRunId)}
                  aria-selected={item.reportRunId === selectedRunId}
                  className={`cursor-pointer border-b last:border-0 hover:bg-muted/30 ${
                    item.reportRunId === selectedRunId ? "bg-muted/40" : ""
                  }`}
                >
                  <td className="px-4 py-2">
                    {/* The row's keyboard stop, and what a middle click opens. */}
                    <HashLink
                      hash={designHash(item.reportRunId, selectedOrgId)}
                      onClick={(e) => e.stopPropagation()}
                      className="rounded-sm underline decoration-border underline-offset-4 hover:decoration-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {item.generatedAt ? formatDateTime(item.generatedAt) : t("page.openDesign")}
                    </HashLink>
                  </td>
                  <td className="px-4 py-2">{item.functionCount}</td>
                  <td className="px-4 py-2">{item.watchCount}</td>
                  <td className="px-4 py-2">{item.ruleCount}</td>
                  <td className="px-4 py-2" data-testid={`fleet-design-applied-${item.reportRunId}`}>
                    {/* The open design's own ledger is newer than the list. */}
                    {item.reportRunId === selectedRunId && detail && !detailLoading ? appliedRefs.size : item.appliedCount}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        </>
      )}
      </StateRegion>

      <StateRegion label={t("page.title")} className="empty:hidden">
      {detailLoading && <p className="text-sm text-muted-foreground" data-state-loading="">{t("page.loadingDesign")}</p>}
      {detailError && selectedRunId && (
        <ReadFailed
          variant={outcome ? "warning" : "inline"}
          message={detailError}
          onRetry={() => loadDetail(selectedRunId)}
          testId="fleet-design-detail-error"
          retryTestId="fleet-design-detail-retry"
        />
      )}
      </StateRegion>

      {outcome && selectedRunId && (
        <div className="space-y-4">
          {/* While the design is read again, these still show what was read before. */}
          <fieldset disabled={detailLoading} className="m-0 min-w-0 space-y-4 border-0 p-0">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              data-testid="fleet-design-review-apply"
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90"
            >
              {t("page.reviewApply")}
            </button>
            <button
              type="button"
              onClick={() => void handleDownload()}
              disabled={downloading}
              data-testid="fleet-design-download"
              className="inline-flex items-center gap-1.5 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              <Download className="h-4 w-4" />
              {t("page.downloadPdf")}
            </button>
            <button
              type="button"
              onClick={() => void handleFileAsDocument()}
              disabled={filing}
              data-testid="fleet-design-file-document"
              className="inline-flex items-center gap-1.5 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              <FileText className="h-4 w-4" />
              {t("page.fileAsDocument")}
            </button>
            {hasAppliedRows && (
              <button
                type="button"
                onClick={() => setConfirmRollback(true)}
                disabled={rollingBack}
                data-testid="fleet-design-header-rollback"
                className="inline-flex items-center gap-1.5 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
              >
                <RotateCcw className="h-4 w-4" />
                {t("result.rollback")}
              </button>
            )}
          </div>

          {rollbackResult && rollbackResult.refused.length > 0 && (
            <div
              className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              data-testid="fleet-design-rollback-refused"
            >
              <p>{t("result.rollbackRefused")}</p>
              <DesignProblemList problems={rollbackResult.refused} outcome={outcome} deviceNames={detail?.deviceNames} className="mt-1 list-disc pl-4" />
            </div>
          )}

          {evidenceTruncated && (
            <p className="text-sm text-amber-700 dark:text-amber-400" data-testid="fleet-design-evidence-truncated">
              {t("page.evidenceTruncated")}
            </p>
          )}

          {drift && <DriftPanel drift={drift} functionLabels={functionLabels} />}

          <FleetDesignViewer
            key={selectedRunId}
            outcome={outcome}
            selection={selection}
            unavailable={Array.isArray(unavailable) ? unavailable.filter((key): key is string => typeof key === "string") : []}
            deviceNames={detail?.deviceNames}
            orgId={detail?.orgId ?? null}
          />
          </fieldset>

          <ConfirmDialog
            open={confirmRollback}
            onClose={() => setConfirmRollback(false)}
            onConfirm={() => void handleHeaderRollback()}
            title={t("result.rollbackConfirmTitle")}
            message={t("result.rollbackConfirmBody")}
            confirmLabel={t("result.rollback")}
            confirmTestId="fleet-design-rollback-confirm"
            isLoading={rollingBack}
          />

          <ApplyDrawer
            open={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            reportRunId={selectedRunId}
            approvalBase={selection.toApproval()}
            functionConfidence={functionConfidence}
            outcome={outcome}
            deviceNames={detail?.deviceNames}
            onApplied={() => {
              setRollbackResult(null);
              if (isStillOpen(selectedRunId)) void loadDetail(selectedRunId);
              void loadList();
            }}
          />
        </div>
      )}
    </div>
  );
}
