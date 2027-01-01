import { Fragment, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { ArrowLeft, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { SECURITY_SWEEP_SKIP_REASONS, type SweepSummary } from "@breeze/shared";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { parseHashGrammar, writeHashKeys } from "@/lib/hashParams";
import { useAuthStore } from "@/stores/auth";
import { usePermissions } from "@/lib/permissions";
import { replaceUrl } from "@/lib/replaceUrl";
import { handleActionError } from "@/lib/runAction";
import { useHashState } from "@/lib/useHashState";
import { cn } from "@/lib/utils";
import AccessDenied from "../../shared/AccessDenied";
import HashLink from "../../shared/HashLink";
import { ListPager } from "../../shared/list";
import { LoadErrorState, StateRegion } from "../../shared/states";
import { showToast } from "../../shared/Toast";
import { SCANS_TABS } from "../scansHash";
import { failedScansHash } from "../useFleetScans";
import { useListPaging } from "../useListPaging";
import { useHeldUntilRead } from "../useHeldUntilRead";
import { useListRead } from "../useListRead";
import SweepCancelDialog, { type SweepCancelRequest } from "./SweepCancelDialog";
import SweepDialog, { type SweepDialogPrefill } from "./SweepDialog";
import { describeSweepProgress } from "./sweepProgress";
import { cancelSweep, cancelSweepGroup, getSweepGroup, isGroupRefusal, listSweeps } from "./sweepsApi";

/** The progress in words; the number of failed scans opens them. It counts the states by the same words as `describeSweepProgress`. */
function ProgressText({ sweep, label }: { sweep: SweepSummary; label: string }) {
  const { t } = useTranslation("security");
  const failed = sweep.progress.failed > 0 ? t("sweeps.progress.failed", { count: sweep.progress.failed }) : null;
  return (
    <p className="mt-1 text-xs text-muted-foreground">
      {label.split(" · ").map((part, i) => (
        <Fragment key={i}>
          {i > 0 && " · "}
          {part === failed
            ? <HashLink hash={failedScansHash(sweep.id)} className="font-medium text-primary hover:underline">{part}</HashLink>
            : part}
        </Fragment>
      ))}
    </p>
  );
}

/** Active sweeps are re-read this often while the tab is mounted. */
const POLL_MS = 10_000;
const PAGE_SIZE = 50;
const PAGE_SIZES = [PAGE_SIZE] as const;
/** The page of the list in the address, beside the keys of `scansHash.ts`, which leave it as it is. */
const PAGE_KEY = "sweeps.page";

const parsePage = (hash: string): number => {
  const value = parseHashGrammar(hash, SCANS_TABS).params[PAGE_KEY]?.[0] ?? "";
  return /^[1-9]\d{0,5}$/.test(value) ? Number(value) : 1;
};

interface SweepsAnswer {
  /** The question it answers. */
  key: string;
  /** The group it is of; null for the list of all sweeps. */
  group: string | null;
  rows: SweepSummary[];
  total: number;
}

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
const NO_SWEEPS: SweepSummary[] = [];

const TONE_BAR: Record<"info" | "success" | "warning", string> = {
  info: "bg-sky-500",
  success: "bg-emerald-500",
  warning: "bg-amber-500",
};

export default function SweepsPanel({
  group,
  onSelectGroup,
}: {
  /** The group shown in detail (`#sweeps&group=<id>`), or null for the list. */
  group: string | null;
  onSelectGroup: (groupId: string | null) => void;
}) {
  const { t } = useTranslation("security");
  // What the routes that cancel a sweep and start one ask for.
  const canRun = usePermissions().can("devices", "execute");
  const userId = useAuthStore((state) => state.user?.id);
  // Null until the address is read, so that no other page is asked for first.
  const [page, setPage] = useHashState<number | null>(null, parsePage);
  const [question, setQuestion] = useState<SweepCancelRequest | null>(null);
  const [resweep, setResweep] = useState<SweepDialogPrefill | null>(null);

  const key = group ? `group:${group}` : page === null ? null : `page:${page}`;
  const answer = useListRead<SweepsAnswer>(
    key,
    async (asked) => {
      if (group) {
        const { sweeps: rows } = await getSweepGroup(group);
        return { key: asked, group, rows, total: rows.length };
      }
      const { data: rows, total } = await listSweeps({ page: page ?? 1, limit: PAGE_SIZE });
      return { key: asked, group: null, rows, total };
    },
    { keepOnFailure: (data) => data.rows.length > 0 },
  );
  // `replace`: in place of an address whose page is gone, to which Back would only lead again.
  const goToPage = (next: number, replace = false) => {
    const hash = writeHashKeys(window.location.hash, { [PAGE_KEY]: next > 1 ? [String(next)] : null }, SCANS_TABS);
    if (replace) replaceUrl(window.location.pathname + window.location.search + hash);
    else window.location.hash = hash;
    setPage(next);
  };
  const { read, known } = useListPaging(answer, {
    listKey: group ?? "",
    page: group ? 1 : (page ?? 1),
    goToPage: (next) => goToPage(next, true),
    rowsOf: (data: SweepsAnswer) => data.rows.length,
    pagesOf: (data: SweepsAnswer) => (data.group ? 1 : Math.ceil(data.total / PAGE_SIZE)),
  });
  // Rows of the list never stand in for those of a group, nor the other way round.
  const shown = read.data?.group === group ? read.data : null;
  const sweeps = shown?.rows ?? NO_SWEEPS;
  // Rows of another page: nothing is done with them.
  const turning = shown !== null && shown.key !== key;

  const active = useMemo(() => sweeps.filter((s) => s.state === "active"), [sweeps]);
  const hasActive = active.length > 0;
  // A person limited to some sites or devices, who gets no skip counts, may cancel only what they started.
  const mayCancel = (s: SweepSummary) => canRun && (Object.keys(s.skipped).length > 0 || s.createdBy?.id === userId);
  const { loading, reload } = answer;
  const { held: busyIds, hold, letGo, release } = useHeldUntilRead(loading);
  useEffect(() => {
    if (!hasActive || loading) return;
    const timer = setTimeout(reload, POLL_MS);
    return () => clearTimeout(timer);
  }, [hasActive, loading, reload]);

  // A sweep and its group are cancelled one after the other: while one is under way, the other is held.
  const sweepHeld = (s: SweepSummary) => turning || busyIds.has(s.id) || busyIds.has(s.groupId);
  const groupHeld = turning || (group !== null && busyIds.has(group)) || sweeps.some((s) => busyIds.has(s.id));
  // A question about rows of another page or view goes with them.
  useIsomorphicLayoutEffect(() => setQuestion(null), [key]);

  // Cancels exactly what the question named, whatever the list shows by now.
  const cancel = async ({ id, group: whole }: SweepCancelRequest) => {
    hold(id);
    try {
      await (whole ? cancelSweepGroup(id) : cancelSweep(id));
    } catch (err) {
      if (whole && isGroupRefusal(err)) {
        // Refused as a whole: the list is right as it is.
        showToast({ type: "error", message: t("sweeps.panel.groupCancelRefused") });
        release(id);
        return;
      }
      handleActionError(err, t("common:states.error"));
    }
    // Also after a failure: the answer may have been lost on its way.
    letGo(id);
    reload();
  };

  const openResweep = (s: SweepSummary) =>
    setResweep({
      ruleSetIds: s.ruleSets.map((r) => r.id),
      ruleSetNames: s.ruleSets.map((r) => r.name ?? r.id),
      scanType: s.scanType,
      ...(s.scanType === "custom" && s.paths ? { paths: s.paths } : {}),
      // SweepSummary does not store the scope, so the dialog opens at the
      // scope step with the sets, scan type and custom paths pre-filled.
      rescope: true,
    });

  if (read.error?.kind === "forbidden") return <AccessDenied testId="sweeps-denied" />;

  return (
    <StateRegion label={t("sweeps.title")}>
    <div data-testid="sweeps-panel" className="space-y-4">
      {shown && read.error && (
        <div role="alert" data-testid="sweeps-refresh-error" className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive-ink">
          {t("sweeps.panel.refreshFailed")}
        </div>
      )}

      {group && (
        <div data-testid="sweep-group-detail" className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            data-testid="sweep-group-back"
            onClick={() => onSelectGroup(null)}
            className="inline-flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="h-4 w-4" />
            {t("sweeps.panel.allSweeps")}
          </button>
          {hasActive && sweeps.every(mayCancel) && (
            <button
              type="button"
              data-testid="sweep-group-cancel-all"
              // Not `disabled`: the question returns the focus here.
              aria-disabled={groupHeld}
              onClick={() => { if (!groupHeld) setQuestion({ id: group, group: true, sweeps: active }); }}
              className="rounded-md border border-destructive/40 px-3 py-1.5 text-sm text-destructive hover:bg-destructive/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {t("sweeps.panel.cancelAll")}
            </button>
          )}
        </div>
      )}

      {!shown ? (
        read.error ? (
          <LoadErrorState error={read.error} onRetry={read.reload} title={t("sweeps.panel.loadFailed")} testId="sweeps" />
        ) : (
          <div className="flex justify-center py-10" data-state-loading>
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        )
      ) : sweeps.length === 0 ? (
        <p data-testid="sweeps-empty" className="rounded-lg border bg-card p-6 text-sm text-muted-foreground">
          {t("sweeps.panel.empty")}
          {canRun && (
            <>
              {" "}
              <a href="/security/detection-rules" className="font-medium text-primary hover:underline">{t("detectionRules.title")}</a>
            </>
          )}
        </p>
      ) : (
        <div className={cn("overflow-x-auto rounded-lg border bg-card", turning && "opacity-60")} aria-busy={turning || undefined}>
          <table className="w-full text-sm">
            <thead className="border-b text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-3 py-2">{t("sweeps.panel.columns.ruleSets")}</th>
                <th className="px-3 py-2">{t("sweeps.panel.columns.origin")}</th>
                <th className="px-3 py-2">{t("sweeps.panel.columns.progress")}</th>
                <th className="px-3 py-2">{t("sweeps.panel.columns.skipped")}</th>
                <th className="px-3 py-2">{t("sweeps.panel.columns.degraded")}</th>
                <th className="px-3 py-2">{t("sweeps.panel.columns.threats")}</th>
                <th className="px-3 py-2">{t("sweeps.panel.columns.created")}</th>
                <th className="px-3 py-2">{t("sweeps.panel.columns.state")}</th>
                <th className="sticky right-0 bg-card px-3 py-2"><span className="sr-only">{t("common:labels.actions")}</span></th>
              </tr>
            </thead>
            <tbody>
              {sweeps.map((s) => {
                const progress = describeSweepProgress(s);
                // Server-counted children the claim failed because a pinned
                // set was republished (#10049) — not inferred from versions.
                const changed = s.progress.ruleSetChanged > 0;
                const skippedTotal = Object.values(s.skipped).reduce((a, b) => a + (b ?? 0), 0);
                const restricted = Object.keys(s.skipped).length === 0;
                return (
                  <tr key={s.id} data-testid={`sweep-row-${s.id}`} className="border-b align-top last:border-0">
                    <td className="px-3 py-2">
                      <ul className="space-y-0.5">
                        {s.ruleSets.map((r) => (
                          <li key={r.id}>
                            {r.name ? (
                              <a href={`/security/detection-rules#${r.id}`} className="font-medium text-primary hover:underline">
                                {r.name}
                              </a>
                            ) : (
                              // Deleted, or not this person's to see: there is nothing to open.
                              r.id
                            )}{" "}
                            · {t("sweeps.version", { version: r.version })}
                          </li>
                        ))}
                      </ul>
                      <p className="text-xs text-muted-foreground">
                        {s.orgName ?? s.orgId} · {t(/* i18n-dynamic */ `sweeps.panel.scanType.${s.scanType}`)}
                      </p>
                      {changed && (
                        <p data-testid={`sweep-rules-changed-${s.id}`} className="mt-1 text-xs text-warning-ink">
                          {t("sweeps.panel.rulesChanged")}
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-2">{t(/* i18n-dynamic */ `sweeps.panel.origin.${s.origin}`)}</td>
                    <td className="min-w-40 px-3 py-2">
                      <div data-testid={`sweep-progress-${s.id}`}>
                        <div
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={progress.percent}
                          aria-label={progress.label}
                          className="h-2 w-full overflow-hidden rounded-full bg-muted"
                        >
                          <div className={`h-full ${TONE_BAR[progress.tone]}`} style={{ width: `${progress.percent}%` }} />
                        </div>
                        <ProgressText sweep={s} label={progress.label} />
                        {s.state === "active" && s.progress.queued + s.progress.running > 0 && (
                          <p className="text-xs text-muted-foreground">
                            {[
                              s.progress.queued > 0 ? t("sweeps.panel.queued", { queued: s.progress.queued }) : null,
                              s.progress.running > 0 ? t("sweeps.panel.running", { running: s.progress.running }) : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </p>
                        )}
                      </div>
                    </td>
                    <td className="min-w-48 px-3 py-2" data-testid={`sweep-skipped-${s.id}`}>
                      {restricted ? "—" : skippedTotal}
                      {skippedTotal > 0 && (
                        <ul className="mt-0.5 space-y-0.5 text-xs text-muted-foreground">
                          {SECURITY_SWEEP_SKIP_REASONS.filter((reason) => (s.skipped[reason] ?? 0) > 0).map((reason) => (
                            <li key={reason}>{t(/* i18n-dynamic */ `sweeps.skipReasons.${reason}`, { count: s.skipped[reason] ?? 0 })}</li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td className="px-3 py-2">{s.progress.degraded}</td>
                    <td className="px-3 py-2">{s.progress.threatsFound}</td>
                    <td className="px-3 py-2 text-xs">
                      <div>{s.createdBy?.name ?? "—"}</div>
                      <div className="text-muted-foreground">{formatDateTime(s.createdAt)}</div>
                    </td>
                    <td className="px-3 py-2">
                      <span data-testid={`sweep-state-${s.id}`}>{t(/* i18n-dynamic */ `sweeps.panel.state.${s.state}`)}</span>
                    </td>
                    <td className="sticky right-0 space-y-1 bg-card px-3 py-2 text-right">
                      {mayCancel(s) && s.state === "active" && (
                        <button
                          type="button"
                          data-testid={`sweep-cancel-${s.id}`}
                          // Not `disabled`: the question returns the focus here.
                          aria-disabled={sweepHeld(s)}
                          onClick={() => { if (!sweepHeld(s)) setQuestion({ id: s.id, sweeps: [s] }); }}
                          className="block w-full rounded-md border border-destructive/40 px-2 py-1 text-xs text-destructive hover:bg-destructive/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                        >
                          {t("sweeps.panel.cancel")}
                        </button>
                      )}
                      {canRun && changed && (
                        <button
                          type="button"
                          data-testid={`sweep-resweep-${s.id}`}
                          aria-disabled={turning}
                          onClick={() => { if (!turning) openResweep(s); }}
                          className="block w-full rounded-md border px-2 py-1 text-xs hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                        >
                          {t("sweeps.panel.resweep")}
                        </button>
                      )}
                      {!group && (
                        <button
                          type="button"
                          data-testid={`sweep-open-group-${s.id}`}
                          aria-disabled={turning}
                          onClick={() => { if (!turning) onSelectGroup(s.groupId); }}
                          className="block w-full rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                        >
                          {t("sweeps.panel.openGroup")}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {!group && known && known.total > 0 && (
        <ListPager
          page={page ?? 1}
          pageSize={PAGE_SIZE}
          total={known.total}
          pageRowCount={sweeps.length}
          // From a page that is gone the pager leads to the last one by itself.
          onPageChange={(next) => goToPage(next, (page ?? 1) > Math.max(1, Math.ceil(known.total / PAGE_SIZE)))}
          onPageSizeChange={() => {}}
          pageSizes={PAGE_SIZES}
          busy={turning}
          testId="sweeps-pager"
        />
      )}

      {question && (
        <SweepCancelDialog
          request={question}
          onClose={() => setQuestion(null)}
          onConfirm={() => {
            setQuestion(null);
            void cancel(question);
          }}
        />
      )}
      {resweep && <SweepDialog prefill={resweep} onClose={() => setResweep(null)} />}
    </div>
    </StateRegion>
  );
}
