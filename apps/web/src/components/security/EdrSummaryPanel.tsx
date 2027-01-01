import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useRef } from "react";
import { Activity, Loader2, ShieldAlert, ShieldCheck } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import ReadFailed from "../shared/ReadFailed";
import {
  AccessDenied,
  ErrorState,
  LoadingState,
  StateRegion,
  readBody,
  useRead,
  type Read,
} from "../shared/states";
import SecurityStatCard from "./SecurityStatCard";
import { filterOf } from "./threats/findingFilters";
import { findingsHref } from "./threats/findingLinks";
import {
  COVERAGE_STATES,
  coverageStateLabel,
  fetchSecurityAgentCoverage,
  vendorLabel,
  type CoverageVendorSummary,
} from "@/lib/securityAgentCoverage";
import { fetchEdrStatus } from "@/lib/edrProviders";
import { ENABLE_EDR_INTEGRATIONS } from "../../lib/featureFlags";
import { claimSamePageHashClick } from "@/lib/samePageHashClick";
import EdrProviderStrip from "./EdrProviderStrip";
interface S1Summary {
  totalAgents: number;
  mappedDevices: number;
  infectedAgents: number;
  activeThreats: number;
  highOrCriticalThreats: number;
  pendingActions: number;
  reportedThreatCount: number;
}
interface S1Status {
  integration: {
    id: string;
  } | null;
  summary: S1Summary;
}
interface HuntressStatus {
  integration: {
    id: string;
  } | null;
  coverage: {
    totalAgents: number;
    mappedAgents: number;
    unmappedAgents: number;
    offlineAgents: number;
  };
  incidents: {
    open: number;
  };
}
/** What the list shows of one product as it opens: the same states that its number here counts. */
const openThreatsOf = (source: string) => findingsHref(filterOf({ source: [source] }));
/** Reads one part of the panel. A failure leaves a line in the console: the card only says that it failed. */
function usePanelRead<T>(url: string | null, load: (signal: AbortSignal) => Promise<T>): Read<T> {
  return useRead(url, async (_url, signal) => {
    try {
      return await load(signal);
    } catch (err) {
      if (!signal.aborted) console.error(`[EdrSummaryPanel] ${url} failed:`, err);
      throw err;
    }
  });
}
const pending = (read: Read<unknown>) => read.data === null && read.error === null;
const denied = (read: Read<unknown>) => read.error?.kind === "forbidden";

/** The place of a provider's cards while they are not there: its failure, or the read that follows Retry. */
function ProviderGap({ read, provider, id }: { read: Read<unknown>; provider: string; id: "s1" | "huntress" }) {
  const { t } = useTranslation("security");
  // One line, no alert: the Huntress status is only for people who manage the whole
  // partner, so for everybody else this is the normal state of the page.
  if (denied(read))
    return (
      <p className="text-sm text-muted-foreground" data-testid={`edr-${id}-denied`}>
        {t("securityEdrSummaryPanel.providerDenied", { provider })}
      </p>
    );
  if (read.error)
    return (
      <ReadFailed
        variant="warning"
        message={t("securityEdrSummaryPanel.providerFailed", { provider })}
        onRetry={read.reload}
        testId={`edr-${id}-failed`}
        retryTestId={`edr-${id}-retry`}
      />
    );
  return pending(read) ? <LoadingState layout="block" rows={2} label={provider} testId={`edr-${id}-loading`} /> : null;
}

export default function EdrSummaryPanel() {
  const { t } = useTranslation("security");
  const s1Read = usePanelRead("/s1/status", async (signal) =>
    readBody<S1Status>(await fetchWithAuth("/s1/status", { signal })));
  const huntressRead = usePanelRead("/huntress/status", async (signal) =>
    readBody<HuntressStatus>(await fetchWithAuth("/huntress/status", { signal })));
  const coverageRead = usePanelRead("/edr/security-agents/coverage", () => fetchSecurityAgentCoverage());
  // The other providers, which have one status for all of them.
  const edrRead = usePanelRead(ENABLE_EDR_INTEGRATIONS ? "/edr/status" : null, () => fetchEdrStatus());
  const edrPending = ENABLE_EDR_INTEGRATIONS && pending(edrRead);
  const s1 = s1Read.data;
  const huntress = huntressRead.data;
  const coverage: CoverageVendorSummary[] = coverageRead.data?.summary ?? [];
  // The panel draws once all of them have answered; a Retry after that keeps what is on screen.
  const answered = useRef(false);
  if (!pending(s1Read) && !pending(huntressRead) && !pending(coverageRead) && !edrPending) answered.current = true;
  const loading = !answered.current;
  // An unconfigured integration answers { integration: null }: that is no failure.
  const showS1 = s1?.integration != null;
  const showHuntress = huntress?.integration != null;
  const showCoverage = coverage.length > 0;
  if (loading) {
    return (
      <div
        className="rounded-lg border bg-card p-6 shadow-xs"
        data-testid="edr-summary-panel"
      >
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("securityEdrSummaryPanel.loadingEDRPosture")}
        </div>
      </div>
    );
  }
  const showEdr = (edrRead.data?.providers.length ?? 0) > 0;
  // One notice speaks for all of them only while nothing else is there to contradict it.
  const alike = (refused: boolean) =>
    [s1Read, huntressRead].every((read) => read.error !== null && denied(read) === refused) &&
    !showEdr && (edrRead.error === null || denied(edrRead) === refused);
  const bothDenied = alike(true);
  const oneFailure = bothDenied || alike(false);
  const providerGap = s1 === null || huntress === null;
  // Coverage says something about a provider: with none connected there is nothing to miss.
  const coverageMissing = coverageRead.error !== null && (showS1 || showHuntress);
  if (!showS1 && !showHuntress && !showCoverage && !providerGap && !showEdr && edrRead.error === null) return null;
  return (
    <div
      className="rounded-lg border bg-card p-6 shadow-xs"
      data-testid="edr-summary-panel"
    >
      <div className="mb-4 flex items-center gap-2">
        <ShieldAlert className="h-4 w-4 text-primary" />
        <h3 className="text-lg font-semibold">
          {t("securityEdrSummaryPanel.endpointDetectionAndAmpResponse")}
        </h3>
      </div>
      <StateRegion label={t("securityEdrSummaryPanel.endpointDetectionAndAmpResponse")}>
      {providerGap && (
        <div className="mb-4 space-y-2">
          {bothDenied ? (
            <AccessDenied testId="edr-summary-denied" />
          ) : oneFailure ? (
            <ErrorState
              size="sm"
              title={t("securityEdrSummaryPanel.edrStatusUnavailable")}
              onRetry={() => {
                s1Read.reload();
                huntressRead.reload();
                if (edrRead.error) edrRead.reload();
              }}
              testId="edr-summary-error"
            />
          ) : (
            <>
              <ProviderGap read={s1Read} provider="SentinelOne" id="s1" />
              <ProviderGap read={huntressRead} provider="Huntress" id="huntress" />
            </>
          )}
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {showS1 && s1 && (
          <>
            <div data-testid="edr-card-s1-active-threats">
              <SecurityStatCard
                icon={ShieldAlert}
                label={t("securityEdrSummaryPanel.sentineloneActiveThreats")}
                value={s1.summary.activeThreats}
                variant={s1.summary.activeThreats > 0 ? "danger" : "success"}
                detail={t("securityEdrSummaryPanel.highOrCriticalCount", { count: s1.summary.highOrCriticalThreats })}
              />
            </div>
            <div data-testid="edr-card-s1-coverage">
              <SecurityStatCard
                icon={ShieldCheck}
                label={t("securityEdrSummaryPanel.sentineloneAgents")}
                value={`${s1.summary.mappedDevices}/${s1.summary.totalAgents}`}
                detail={t("securityEdrSummaryPanel.infectedCount", { count: s1.summary.infectedAgents })}
                variant={s1.summary.infectedAgents > 0 ? "warning" : "default"}
              />
            </div>
          </>
        )}

        {showHuntress && huntress && (
          <>
            <div data-testid="edr-card-huntress-open-incidents">
              <SecurityStatCard
                icon={Activity}
                label={t("securityEdrSummaryPanel.huntressOpenIncidents")}
                value={huntress.incidents.open}
                variant={huntress.incidents.open > 0 ? "danger" : "success"}
              />
            </div>
            <div data-testid="edr-card-huntress-coverage">
              <SecurityStatCard
                icon={ShieldCheck}
                label={t("securityEdrSummaryPanel.huntressAgents")}
                value={`${huntress.coverage.mappedAgents}/${huntress.coverage.totalAgents}`}
                detail={[
                  t("securityEdrSummaryPanel.offlineCount", { count: huntress.coverage.offlineAgents }),
                  t("securityEdrSummaryPanel.unmappedCount", { count: huntress.coverage.unmappedAgents }),
                ].join(", ")}
                variant={
                  huntress.coverage.unmappedAgents > 0 ? "warning" : "default"
                }
              />
            </div>
          </>
        )}
      </div>
      {(showS1 || showHuntress) && (
        <p className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {showS1 && (
            <a href={openThreatsOf("sentinelone")} onClick={claimSamePageHashClick} className="text-primary hover:underline">
              {t("securityEdrSummaryPanel.openProvider", { provider: "SentinelOne" })}
            </a>
          )}
          {showHuntress && (
            <a href={openThreatsOf("huntress")} onClick={claimSamePageHashClick} className="text-primary hover:underline">
              {t("securityEdrSummaryPanel.openProvider", { provider: "Huntress" })}
            </a>
          )}
        </p>
      )}
      {!oneFailure && <EdrProviderStrip read={edrRead} className={showS1 || showHuntress ? "mt-4" : undefined} />}
      {showCoverage && (
        <div
          className="mt-6 border-t pt-4"
          data-testid="edr-security-agent-coverage"
        >
          <h4 className="mb-3 text-sm font-semibold">
            {t("securityAgentCoverage.title")}
          </h4>
          <div className="space-y-3">
            {coverage.map((v) => (
              <div key={v.vendor} data-testid={`coverage-vendor-${v.vendor}`}>
                <p className="mb-1 text-sm font-medium">
                  {vendorLabel(v.vendor)}
                </p>
                <dl className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
                  {COVERAGE_STATES.map((state) => (
                    <div key={state} className="flex items-center gap-1.5">
                      <dt className="text-muted-foreground">
                        {coverageStateLabel(t, state)}
                      </dt>
                      <dd
                        className="font-semibold"
                        data-testid={`coverage-count-${v.vendor}-${state}`}
                      >
                        {v.counts?.[state] ?? 0}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
        </div>
      )}
      {coverageMissing && (
        <div className="mt-6 border-t pt-4">
          {denied(coverageRead) ? (
            <AccessDenied testId="edr-coverage-denied" message={t("securityEdrSummaryPanel.coverageDenied")} />
          ) : (
            <ReadFailed
              variant="warning"
              message={t("securityEdrSummaryPanel.coverageFailed")}
              onRetry={coverageRead.reload}
              testId="edr-coverage-failed"
              retryTestId="edr-coverage-retry"
            />
          )}
        </div>
      )}
      </StateRegion>
    </div>
  );
}
