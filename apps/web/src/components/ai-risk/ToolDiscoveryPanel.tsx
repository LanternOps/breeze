import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import AccessDenied from "../shared/AccessDenied";
import { formatNumber, formatPercent } from "@/lib/i18n/format";
import { parseToolDiscoveryReport, type ToolDiscoveryReport } from "./toolDiscoveryReport";

/**
 * "Tool discovery" tab of the AI risk dashboard (#12421 W04): how Breeze AI
 * finds tools through tool search and how its calls end, from
 * GET /ai/admin/tool-discovery. Read-only.
 *
 * The panel loads its own report, only while its tab is open: the report
 * reads up to 31 days of telemetry, and a failure here (including the 404 an
 * API older than the endpoint returns) stays inside this tab instead of
 * raising the dashboard-wide error banner.
 */

type State =
  | { kind: "loading" }
  | { kind: "error"; timedOut: boolean }
  | { kind: "denied" }
  | { kind: "noOrg" }
  | { kind: "ready"; report: ToolDiscoveryReport };

interface Props {
  /** ISO start of the window; the API defaults the end to now. */
  since: string;
}

const pct = (value: number) => formatPercent(value, { maximumFractionDigits: 0 });

export function ToolDiscoveryPanel({ since }: Props) {
  const { t } = useTranslation("security");
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    let active = true;
    setState({ kind: "loading" });
    (async () => {
      try {
        const res = await fetchWithAuth(`/ai/admin/tool-discovery?since=${encodeURIComponent(since)}`);
        if (!active) return;
        if (res.status === 403) {
          setState({ kind: "denied" });
          return;
        }
        // The API answers 400 org_required to a partner/system caller with no
        // organization selected (an all-zero report there would read as "no
        // AI activity" for an org nobody chose), and 503 report_timeout when
        // its reads ran past their time limit.
        if (res.status === 400 || res.status === 503) {
          const body: unknown = await res.json().catch(() => null);
          if (!active) return;
          const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
          if (res.status === 400 && code === "org_required") {
            setState({ kind: "noOrg" });
            return;
          }
          if (res.status === 503 && code === "report_timeout") {
            console.error("[ai-risk] tool discovery report timed out");
            setState({ kind: "error", timedOut: true });
            return;
          }
        }
        const report = res.ok ? parseToolDiscoveryReport(await res.json()) : null;
        if (!active) return;
        if (!report) {
          console.error("[ai-risk] tool discovery read failed", res.status);
          setState({ kind: "error", timedOut: false });
          return;
        }
        setState({ kind: "ready", report });
      } catch (err) {
        if (!active) return;
        console.error("[ai-risk] tool discovery read failed", err);
        setState({ kind: "error", timedOut: false });
      }
    })();
    return () => {
      active = false;
    };
  }, [since, attempt]);

  const header = (
    <div className="mb-4">
      <h2 className="text-lg font-semibold">{t("aiRiskToolDiscovery.title")}</h2>
      <p className="text-sm text-muted-foreground">{t("aiRiskToolDiscovery.description")}</p>
    </div>
  );

  if (state.kind === "loading") {
    return (
      <div>
        {header}
        <div className="h-56 animate-pulse rounded-lg border bg-muted/30" />
      </div>
    );
  }

  if (state.kind === "denied") {
    return (
      <div>
        {header}
        <AccessDenied testId="ai-risk-discovery-access-denied" />
      </div>
    );
  }

  if (state.kind === "noOrg") {
    return (
      <div>
        {header}
        <div
          data-testid="ai-risk-discovery-no-org"
          className="rounded-lg border bg-card p-8 text-center text-sm text-muted-foreground shadow-xs"
        >
          {t("aiRiskToolDiscovery.chooseOrg")}
        </div>
      </div>
    );
  }

  if (state.kind === "error") {
    return (
      <div>
        {header}
        <div
          data-testid="ai-risk-discovery-error"
          className="flex items-center justify-between gap-4 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive-ink"
        >
          <span>{state.timedOut ? t("aiRiskToolDiscovery.timeout") : t("aiRiskToolDiscovery.error")}</span>
          <button
            type="button"
            data-testid="ai-risk-discovery-retry"
            onClick={retry}
            className="inline-flex items-center gap-1.5 rounded-lg border bg-card px-3 py-1.5 text-sm font-medium text-foreground hover:bg-muted"
          >
            <RefreshCw className="h-4 w-4" />
            {t("aiRiskToolDiscovery.retry")}
          </button>
        </div>
      </div>
    );
  }

  const { report } = state;
  if (report.turns === 0 && report.searches === 0 && report.perTool.length === 0) {
    return (
      <div>
        {header}
        <div
          data-testid="ai-risk-discovery-empty"
          className="rounded-lg border bg-card p-8 text-center text-sm text-muted-foreground shadow-xs"
        >
          {t("aiRiskToolDiscovery.empty")}
        </div>
      </div>
    );
  }

  const tiles = [
    { label: t("aiRiskToolDiscovery.turns"), value: formatNumber(report.turns) },
    { label: t("aiRiskToolDiscovery.searches"), value: formatNumber(report.searches) },
    {
      label: t("aiRiskToolDiscovery.searchesPerTurn"),
      value: t("aiRiskToolDiscovery.searchesPerTurnValue", {
        p50: formatNumber(report.searchesPerTurn.p50),
        p90: formatNumber(report.searchesPerTurn.p90),
      }),
    },
    { label: t("aiRiskToolDiscovery.emptySearchRate"), value: pct(report.emptySearchRate) },
  ];

  return (
    <div className="space-y-4">
      {header}

      <div data-testid="ai-risk-discovery-summary" className="grid grid-cols-2 gap-4 md:grid-cols-4">
        {tiles.map((tile) => (
          <div key={tile.label} className="rounded-lg border bg-card p-4 shadow-xs">
            <p className="text-sm text-muted-foreground">{tile.label}</p>
            <p className="mt-1 text-lg font-semibold tabular-nums">{tile.value}</p>
          </div>
        ))}
      </div>

      <section className="rounded-lg border bg-card shadow-xs">
        <h3 className="border-b px-4 py-3 text-sm font-medium">{t("aiRiskToolDiscovery.perTool")}</h3>
        <div className="overflow-x-auto">
          <table data-testid="ai-risk-discovery-per-tool" className="w-full text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-4 py-2 font-medium">{t("aiRiskToolDiscovery.colTool")}</th>
                <th className="px-4 py-2 text-right font-medium">{t("aiRiskToolDiscovery.colCalls")}</th>
                <th className="px-4 py-2 text-right font-medium">{t("aiRiskToolDiscovery.colSchemaInvalid")}</th>
                <th className="px-4 py-2 text-right font-medium">{t("aiRiskToolDiscovery.colSearched")}</th>
                <th className="px-4 py-2 text-right font-medium">{t("aiRiskToolDiscovery.colAlwaysLoaded")}</th>
                <th className="px-4 py-2 text-right font-medium">{t("aiRiskToolDiscovery.colLoadedEarlier")}</th>
                <th className="px-4 py-2 text-right font-medium">{t("aiRiskToolDiscovery.colUnattributed")}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {report.perTool.map((row) => (
                <tr key={row.tool}>
                  <td className="px-4 py-2 font-mono text-xs">{row.tool}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{formatNumber(row.calls)}</td>
                  <td className="px-4 py-2 text-right tabular-nums">
                    {t("aiRiskToolDiscovery.schemaInvalidValue", {
                      invalid: formatNumber(row.schemaInvalid),
                      rate: pct(row.schemaInvalidRate),
                    })}
                  </td>
                  <td className="px-4 py-2 text-right tabular-nums">{formatNumber(row.byDiscovery.searched_this_turn)}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{formatNumber(row.byDiscovery.always_loaded)}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{formatNumber(row.byDiscovery.loaded_earlier)}</td>
                  <td className="px-4 py-2 text-right tabular-nums">{formatNumber(row.byDiscovery.unknown)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {report.topEmptyQueries.length > 0 && (
          <section data-testid="ai-risk-discovery-empty-queries" className="rounded-lg border bg-card shadow-xs">
            <h3 className="border-b px-4 py-3 text-sm font-medium">{t("aiRiskToolDiscovery.topEmptyQueries")}</h3>
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">{t("aiRiskToolDiscovery.colQuery")}</th>
                  <th className="px-4 py-2 text-right font-medium">{t("aiRiskToolDiscovery.colCount")}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {report.topEmptyQueries.map((q) => (
                  <tr key={q.query}>
                    <td className="break-all px-4 py-2">{q.query}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{formatNumber(q.count)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        {report.discoveredNotCalled.length > 0 && (
          <section data-testid="ai-risk-discovery-not-called" className="rounded-lg border bg-card shadow-xs">
            <div className="border-b px-4 py-3">
              <h3 className="text-sm font-medium">{t("aiRiskToolDiscovery.discoveredNotCalled")}</h3>
              <p className="mt-1 text-xs text-muted-foreground">{t("aiRiskToolDiscovery.discoveredNotCalledHint")}</p>
            </div>
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">{t("aiRiskToolDiscovery.colTool")}</th>
                  <th className="px-4 py-2 text-right font-medium">{t("aiRiskToolDiscovery.colTimesFound")}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {report.discoveredNotCalled.map((d) => (
                  <tr key={d.tool}>
                    <td className="px-4 py-2 font-mono text-xs">{d.tool}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{formatNumber(d.discovered)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        {report.searchHintCandidates.length > 0 && (
          <section data-testid="ai-risk-discovery-hint-candidates" className="rounded-lg border bg-card shadow-xs">
            <div className="border-b px-4 py-3">
              <h3 className="text-sm font-medium">{t("aiRiskToolDiscovery.hintCandidates")}</h3>
              <p className="mt-1 text-xs text-muted-foreground">{t("aiRiskToolDiscovery.hintCandidatesHint")}</p>
            </div>
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted-foreground">
                <tr>
                  <th className="px-4 py-2 font-medium">{t("aiRiskToolDiscovery.colWord")}</th>
                  <th className="px-4 py-2 text-right font-medium">{t("aiRiskToolDiscovery.colCount")}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {report.searchHintCandidates.map((w) => (
                  <tr key={w.word}>
                    <td className="px-4 py-2">{w.word}</td>
                    <td className="px-4 py-2 text-right tabular-nums">{formatNumber(w.count)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </div>

      {report.neverDiscovered.length > 0 && (
        <details data-testid="ai-risk-discovery-never" className="rounded-lg border bg-card px-4 py-3 shadow-xs">
          <summary className="cursor-pointer text-sm font-medium">
            {t("aiRiskToolDiscovery.neverDiscovered", { total: formatNumber(report.neverDiscovered.length) })}
          </summary>
          <ul className="mt-3 flex flex-wrap gap-2">
            {report.neverDiscovered.map((name) => (
              <li key={name} className="rounded border bg-muted/40 px-2 py-0.5 font-mono text-xs">
                {name}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
