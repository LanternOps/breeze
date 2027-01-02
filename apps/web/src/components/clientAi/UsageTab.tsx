import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Download, Loader2 } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { showToast } from "../shared/Toast";
import ReadFailed from "../shared/ReadFailed";
import { CardField, DataCard, ResponsiveTable } from "../shared/ResponsiveTable";
import { navigateTo } from "@/lib/navigation";
import { formatCurrency, formatNumber } from "@/lib/i18n/format";
import { useClientAiOrgs, useHeaderOrgFilter, useOrgFilterOptions } from "./useHeaderOrgFilter";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";

/**
 * AI for Office — usage & billing report (spec §8, §9.4). The CSV is the MSP's
 * resale-invoicing artifact (Plan-4 Task 4 pins its column order server-side).
 * GET-only component: list + CSV export, no mutations — deliberately NOT in
 * the no-silent-mutations TARGET_GLOBS.
 */

/** Row/totals shapes of GET /client-ai/admin/usage (Plan-4 Task 4). */
interface UsageRow {
  month: string;
  orgId: string;
  orgName: string | null;
  clientUserId: string | null;
  userEmail: string | null;
  messageCount: number;
  sessionCount: number;
  inputTokens: number;
  outputTokens: number;
  costCents: number;
}

interface UsageTotals {
  messageCount: number;
  sessionCount: number;
  inputTokens: number;
  outputTokens: number;
  costCents: number;
}

function currentMonthKey(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

const formatCost = (cents: number) => formatCurrency(cents / 100);
const formatTokens = (n: number) =>
  n >= 1_000_000
    ? `${formatNumber(n / 1_000_000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}M`
    : n >= 1_000
      ? `${formatNumber(n / 1_000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}K`
      : formatNumber(n);

interface OrgGroup {
  orgId: string;
  orgName: string | null;
  rows: UsageRow[];
  subtotal: UsageTotals;
}

/** The figures of an organization, a person or the whole report, as the lines of a card. */
function UsageFields({ usage }: { usage: UsageTotals }) {
  const { t } = useTranslation("ai");
  return (
    <div className="mt-2 space-y-1 tabular-nums">
      <CardField label={t("usageTab.columns.messages")}>{usage.messageCount}</CardField>
      <CardField label={t("usageTab.columns.sessions")}>{usage.sessionCount}</CardField>
      <CardField label={t("usageTab.columns.tokens")}>
        {`${formatTokens(usage.inputTokens)} / ${formatTokens(usage.outputTokens)}`}
      </CardField>
      <CardField label={t("usageTab.columns.cost")}>{formatCost(usage.costCents)}</CardField>
    </div>
  );
}

export default function UsageTab() {
  const { t } = useTranslation("ai");
  const [from, setFrom] = useState(currentMonthKey());
  const [to, setTo] = useState(currentMonthKey());
  const [orgFilter, setOrgFilter] = useHeaderOrgFilter();
  const { orgs, failed: orgsFailed, reload: reloadOrgs } = useClientAiOrgs();
  const orgOptions = useOrgFilterOptions(orgs, orgFilter);
  // Only the newest read's answer is shown: a late one belongs to another filter.
  const readSeq = useRef(0);
  const [rows, setRows] = useState<UsageRow[]>([]);
  const [totals, setTotals] = useState<UsageTotals | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [expandedOrgs, setExpandedOrgs] = useState<Set<string>>(new Set());

  const rangeValid = from !== "" && to !== "" && from <= to;

  const load = useCallback(async () => {
    if (!rangeValid) return;
    const seq = ++readSeq.current;
    try {
      setLoading(true);
      setLoadError(false);
      const qs = new URLSearchParams({ from, to });
      if (orgFilter) qs.set("orgId", orgFilter);
      const res = await fetchWithAuth(
        `/client-ai/admin/usage?${qs.toString()}`,
        { skipOrgIdInjection: !orgFilter },
      );
      if (seq !== readSeq.current) return;
      if (res.status === 401) {
        void navigateTo("/login", { replace: true });
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as {
        rows: UsageRow[];
        totals: UsageTotals;
      };
      if (seq !== readSeq.current) return;
      setRows(body.rows ?? []);
      setTotals(body.totals ?? null);
    } catch {
      if (seq === readSeq.current) setLoadError(true);
    } finally {
      if (seq === readSeq.current) setLoading(false);
    }
  }, [from, to, orgFilter, rangeValid]);

  useEffect(() => {
    void load();
  }, [load]);

  const groups = useMemo<OrgGroup[]>(() => {
    const byOrg = new Map<string, OrgGroup>();
    for (const r of rows) {
      let g = byOrg.get(r.orgId);
      if (!g) {
        g = {
          orgId: r.orgId,
          orgName: r.orgName,
          rows: [],
          subtotal: {
            messageCount: 0,
            sessionCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            costCents: 0,
          },
        };
        byOrg.set(r.orgId, g);
      }
      g.rows.push(r);
      g.subtotal.messageCount += r.messageCount;
      g.subtotal.sessionCount += r.sessionCount;
      g.subtotal.inputTokens += r.inputTokens;
      g.subtotal.outputTokens += r.outputTokens;
      g.subtotal.costCents =
        Math.round((g.subtotal.costCents + r.costCents) * 100) / 100;
    }
    return [...byOrg.values()];
  }, [rows]);

  const toggleOrg = (orgId: string) =>
    setExpandedOrgs((prev) => {
      const next = new Set(prev);
      if (next.has(orgId)) {
        next.delete(orgId);
      } else {
        next.add(orgId);
      }
      return next;
    });

  // CSV export — the BillablesExportCard.tsx blob-download pattern. The
  // filename matches the route's Content-Disposition (Plan-4 Task 4).
  const downloadCsv = async () => {
    if (downloading || !rangeValid) return;
    setDownloading(true);
    try {
      const qs = new URLSearchParams({ from, to });
      if (orgFilter) qs.set("orgId", orgFilter);
      const res = await fetchWithAuth(
        `/client-ai/admin/usage.csv?${qs.toString()}`,
        { skipOrgIdInjection: !orgFilter },
      );
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        showToast({
          type: "error",
          message:
            (body as { error?: string } | null)?.error ??
            t("usageTab.errors.export"),
        });
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `client-ai-usage-${from}-to-${to}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      showToast({ type: "error", message: t("usageTab.errors.export") });
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Range + filter bar */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs">
          {t("usageTab.fromMonth")}
          <input
            type="month"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            className="mt-0.5 block rounded-md border bg-background px-2 py-1.5 text-sm"
            data-testid="ai-office-usage-from"
          />
        </label>
        <label className="text-xs">
          {t("usageTab.toMonth")}
          <input
            type="month"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            className="mt-0.5 block rounded-md border bg-background px-2 py-1.5 text-sm"
            data-testid="ai-office-usage-to"
          />
        </label>
        <label className="max-w-full text-xs">
          {t("common:labels.organization")}
          <select
            value={orgFilter}
            onChange={(e) => setOrgFilter(e.target.value)}
            className="mt-0.5 block max-w-full rounded-md border bg-background px-2 py-1.5 text-sm"
            data-testid="ai-office-usage-org"
          >
            <option value="">{t("usageTab.allOrganizations")}</option>
            {orgOptions.map((o) => (
              <option key={o.orgId} value={o.orgId}>
                {o.orgName}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          onClick={() => void downloadCsv()}
          disabled={downloading || !rangeValid}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
          data-testid="ai-office-usage-export"
        >
          <Download className="h-4 w-4" />
          {downloading ? t("usageTab.exporting") : t("usageTab.exportCsv")}
        </button>
        {!rangeValid && (
          <span className="pb-1.5 text-xs text-destructive">
            {t("usageTab.rangeError")}
          </span>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t("usageTab.utcMonths")}</p>

      {orgsFailed && (
        <ReadFailed
          variant="warning"
          message={t("usageTab.errors.organizations")}
          onRetry={reloadOrgs}
          testId="ai-office-usage-orgs-failed"
          retryTestId="ai-office-usage-orgs-retry"
        />
      )}

      {/* Report: a table, and cards on a phone */}
      {loading ? (
        <div className="flex items-center justify-center rounded-lg border bg-card py-12">
          <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
        </div>
      ) : loadError ? (
        <div
          className="rounded-lg border bg-card p-6 text-sm text-muted-foreground"
          data-testid="ai-office-usage-load-error"
        >
          {t("usageTab.errors.load")}{" "}
          <button
            type="button"
            className="text-primary underline"
            onClick={() => void load()}
          >
            {t("common:actions.retry")}
          </button>
        </div>
      ) : (
        <ResponsiveTable
          table={
            <table className="w-full text-sm">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-2">{t("usageTab.columns.orgUser")}</th>
                  <th className="px-4 py-2">{t("usageTab.columns.month")}</th>
                  <th className="px-4 py-2 text-right">
                    {t("usageTab.columns.messages")}
                  </th>
                  <th className="px-4 py-2 text-right">
                    {t("usageTab.columns.sessions")}
                  </th>
                  <th className="px-4 py-2 text-right">
                    {t("usageTab.columns.tokens")}
                  </th>
                  <th className="px-4 py-2 text-right">
                    {t("usageTab.columns.cost")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {groups.map((g) => {
                  const expanded = expandedOrgs.has(g.orgId);
                  return (
                    <Fragment key={g.orgId}>
                      <tr
                        onClick={() => toggleOrg(g.orgId)}
                        className="cursor-pointer border-b font-medium hover:bg-muted/20"
                        data-testid={`ai-office-usage-org-${g.orgId}`}
                      >
                        <td className="px-4 py-2.5">
                          {/* No handler of its own: its click reaches the row's, which a mouse may hit anywhere. */}
                          <button
                            type="button"
                            aria-expanded={expanded}
                            className="inline-flex min-h-8 items-center gap-1.5 text-left hover:underline"
                          >
                            {expanded ? (
                              <ChevronDown aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
                            ) : (
                              <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
                            )}
                            <span className="[overflow-wrap:anywhere]">{g.orgName ?? g.orgId}</span>
                          </button>
                        </td>
                        <td className="px-4 py-2.5 text-xs text-muted-foreground">
                          {t("usageTab.rowCount", { count: g.rows.length })}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          {g.subtotal.messageCount}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          {g.subtotal.sessionCount}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          {formatTokens(g.subtotal.inputTokens)} /{" "}
                          {formatTokens(g.subtotal.outputTokens)}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          {formatCost(g.subtotal.costCents)}
                        </td>
                      </tr>
                      {expanded &&
                        g.rows.map((r) => (
                          <tr
                            key={`${r.orgId}-${r.clientUserId}-${r.month}`}
                            className="border-b bg-muted/10 last:border-0"
                            data-testid="ai-office-usage-user-row"
                          >
                            <td className="px-4 py-2 pl-12 text-muted-foreground">
                              {r.userEmail ?? r.clientUserId ?? "—"}
                            </td>
                            <td className="px-4 py-2 text-xs text-muted-foreground">
                              {r.month}
                            </td>
                            <td className="px-4 py-2 text-right">
                              {r.messageCount}
                            </td>
                            <td className="px-4 py-2 text-right">
                              {r.sessionCount}
                            </td>
                            <td className="px-4 py-2 text-right">
                              {formatTokens(r.inputTokens)} /{" "}
                              {formatTokens(r.outputTokens)}
                            </td>
                            <td className="px-4 py-2 text-right">
                              {formatCost(r.costCents)}
                            </td>
                          </tr>
                        ))}
                    </Fragment>
                  );
                })}
                {groups.length === 0 && (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-4 py-8 text-center text-muted-foreground"
                    >
                      {t("usageTab.empty")}
                    </td>
                  </tr>
                )}
              </tbody>
              {totals && groups.length > 0 && (
                <tfoot>
                  <tr
                    className="border-t bg-muted/30 font-semibold"
                    data-testid="ai-office-usage-totals"
                  >
                    <td className="px-4 py-2.5" colSpan={2}>
                      {t("usageTab.total")}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {totals.messageCount}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {totals.sessionCount}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {formatTokens(totals.inputTokens)} /{" "}
                      {formatTokens(totals.outputTokens)}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {formatCost(totals.costCents)}
                    </td>
                  </tr>
                </tfoot>
              )}
            </table>
          }
          cards={
            groups.length === 0 ? (
              <DataCard className="py-8 text-center text-muted-foreground">{t("usageTab.empty")}</DataCard>
            ) : (
              <>
                {groups.map((g) => {
                  const expanded = expandedOrgs.has(g.orgId);
                  return (
                    <DataCard key={g.orgId}>
                      <div data-testid={`ai-office-usage-card-${g.orgId}`}>
                        <button
                          type="button"
                          aria-expanded={expanded}
                          onClick={() => toggleOrg(g.orgId)}
                          className="flex min-h-11 w-full items-center gap-1.5 text-left font-medium"
                        >
                          {expanded ? (
                            <ChevronDown aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
                          ) : (
                            <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
                          )}
                          <span className="min-w-0">{g.orgName ?? g.orgId}</span>
                        </button>
                        <p className="text-xs text-muted-foreground">{t("usageTab.rowCount", { count: g.rows.length })}</p>
                        <UsageFields usage={g.subtotal} />
                        {expanded &&
                          g.rows.map((r) => (
                            <div key={`${r.orgId}-${r.clientUserId}-${r.month}`} className="mt-3 border-t pt-3">
                              <p className="text-muted-foreground">{r.userEmail ?? r.clientUserId ?? "—"}</p>
                              <p className="text-xs text-muted-foreground">{r.month}</p>
                              <UsageFields usage={r} />
                            </div>
                          ))}
                      </div>
                    </DataCard>
                  );
                })}
                {totals && (
                  <DataCard className="bg-muted/30 font-semibold">
                    <div data-testid="ai-office-usage-card-totals">
                      {t("usageTab.total")}
                      <UsageFields usage={totals} />
                    </div>
                  </DataCard>
                )}
              </>
            )
          }
        />
      )}
    </div>
  );
}
