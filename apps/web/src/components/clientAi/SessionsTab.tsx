import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Flag,
  FlagOff,
  Loader2,
} from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { Dialog } from "../shared/Dialog";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { ENTITY_LINK_CLASS } from "../shared/EntityLink";
import HashLink from "../shared/HashLink";
import ReadFailed from "../shared/ReadFailed";
import { readBody, useRead } from "../shared/states";
import { runAction, handleActionError } from "@/lib/runAction";
import { navigateTo } from "@/lib/navigation";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { parseDateOnly } from "@/lib/dateOnly";
import { endOfLocalDayIso } from "@/lib/localDate";
import { replaceUrl } from "@/lib/replaceUrl";
import { useHashState } from "@/lib/useHashState";
import { formatCurrency } from "@/lib/i18n/format";
import { useClientAiOrgs, useHeaderOrgFilter, useOrgFilterOptions } from "./useHeaderOrgFilter";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import TranscriptPurgedNotice from "../ai/TranscriptPurgedNotice";

/**
 * AI for Office — client-session audit viewer (spec §9.3). excel_client
 * sessions only (the API constrains this — Plan-4 Task 3). Transcript shows
 * redaction badges derived from redactionCounts (decision 3: counted
 * [REDACTED:type] markers, since ai_messages stores the redacted form),
 * workbook-context chips from tool inputs, and the tool approval trail from
 * ai_tool_executions. Flag/unflag mirror the technician machinery with
 * client_ai.* audit actions.
 */

const PAGE_SIZE = 50;

const sessionHash = (sessionId: string): string => `sessions/${sessionId}`;
function sessionFromHash(hash: string): string | undefined {
  // The id goes into request paths, and the API knows only UUIDs: anything else shows the list.
  return /^sessions\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(hash)?.[1];
}

/** Row shape of GET /client-ai/admin/sessions (Plan-4 Task 3). */
interface SessionListRow {
  id: string;
  orgId: string;
  orgName: string | null;
  clientUserId: string | null;
  userEmail: string | null;
  title: string | null;
  startedAt: string;
  lastActivityAt: string | null;
  turnCount: number;
  totalCostCents: number;
  flaggedAt: string | null;
  flagReason: string | null;
  status: string;
  /** Set when transcript retention emptied the session (#4342 W4). */
  transcriptPurgedAt?: string | null;
}

interface TranscriptMessage {
  id: string;
  role: string;
  content: string | null;
  contentBlocks: unknown;
  toolName: string | null;
  toolInput: unknown;
  toolOutput: unknown;
  createdAt: string;
  /** Derived per message by the API: [REDACTED:type] marker counts. */
  redactionCounts: Record<string, number>;
}

interface ToolExecution {
  id: string;
  toolName: string;
  toolInput: unknown;
  status: string;
  approvedBy: string | null;
  approvedAt: string | null;
  errorMessage: string | null;
  durationMs: number | null;
  createdAt: string;
  completedAt: string | null;
}

interface SessionDetailSession {
  id: string;
  orgId: string;
  orgName: string | null;
  clientUserId: string | null;
  userEmail: string | null;
  title: string | null;
  model: string;
  status: string;
  turnCount: number;
  totalCostCents: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  flaggedAt: string | null;
  flaggedBy: string | null;
  flagReason: string | null;
  createdAt: string;
  lastActivityAt: string | null;
  /** Set when transcript retention emptied the session (#4342 W4). */
  transcriptPurgedAt?: string | null;
}

interface SessionDetail {
  session: SessionDetailSession;
  messages: TranscriptMessage[];
  toolExecutions: ToolExecution[];
}

const formatCost = (cents: number) => formatCurrency(cents / 100);
const formatTime = (iso: string) => formatDateTime(iso);

/** Workbook-context chips (spec §9.3): tool name + range/sheet from toolInput. */
function workbookChips(m: TranscriptMessage): string[] {
  const chips: string[] = [];
  if (m.toolName) chips.push(m.toolName);
  const input = m.toolInput as Record<string, unknown> | null;
  if (input && typeof input.range === "string") chips.push(input.range);
  if (input && typeof input.sheet === "string")
    chips.push(`Sheet: ${input.sheet}`);
  return chips;
}

// Status tokens whose label key differs from the token. `refused` is the
// platform stopping a call before it ran (#10411); its copy is "stopped"
// because AI decisions never say refuse/reject (aiVocabulary.decisions).
const TOOL_STATUS_LABEL_KEY: Record<string, string> = { refused: "stopped" };

function ToolStatusBadge({ status }: { status: string }) {
  const { t } = useTranslation("ai");
  const styles: Record<string, string> = {
    completed:
      "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-400",
    approved:
      "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-400",
    pending:
      "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-400",
    rejected:
      "border-red-200 bg-red-50 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-400",
    failed:
      "border-red-200 bg-red-50 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-400",
    refused:
      "border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-500/30 dark:bg-slate-500/10 dark:text-slate-400",
  };
  return (
    <span
      className={`rounded-full border px-2 py-0.5 text-xs ${styles[status] ?? "border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-500/30 dark:bg-slate-500/10 dark:text-slate-400"}`}
    >
      {t(/* i18n-dynamic */ `sessionsTab.toolStatus.${TOOL_STATUS_LABEL_KEY[status] ?? status}`, { defaultValue: status })}{" "}
      {/* i18n-dynamic */}
    </span>
  );
}

export default function SessionsTab() {
  const { t } = useTranslation("ai");
  // Filters
  const { orgs, failed: orgsFailed, reload: reloadOrgs } = useClientAiOrgs();
  // Only the newest read's answer is shown: a late one belongs to another filter.
  const readSeq = useRef(0);
  const [orgFilter, setOrgFilter] = useHeaderOrgFilter();
  const orgOptions = useOrgFilterOptions(orgs, orgFilter);
  // The API filter is clientUserId, a portal_users UUID, so free text won't do.
  const usersRead = useRead(
    orgFilter ? `/client-ai/admin/orgs/${orgFilter}/users` : null,
    async (url) =>
      (await readBody<{ data?: { id: string; email: string }[] }>(await fetchWithAuth(url))).data ?? [],
  );
  const orgUsers = usersRead.data ?? [];
  const [userFilter, setUserFilter] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [offset, setOffset] = useState(0);
  // List
  const [rows, setRows] = useState<SessionListRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  // The open session is the one the address names (`#sessions/<id>`).
  const [detailId, setDetailId] = useHashState<string | null>(null, sessionFromHash);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  // Flag/unflag
  const [flagOpen, setFlagOpen] = useState(false);
  const [flagReason, setFlagReason] = useState("");
  const [unflagOpen, setUnflagOpen] = useState(false);
  const [mutating, setMutating] = useState(false);

  // A person of the organization before is no filter for this one.
  useEffect(() => {
    setUserFilter("");
    setOffset(0);
  }, [orgFilter]);

  const loadSessions = useCallback(async () => {
    const seq = ++readSeq.current;
    try {
      setLoading(true);
      setLoadError(false);
      const qs = new URLSearchParams({
        limit: String(PAGE_SIZE),
        offset: String(offset),
      });
      if (orgFilter) qs.set("orgId", orgFilter);
      if (userFilter) qs.set("clientUserId", userFilter);
      // Whole days as the person has them, like the times in the table.
      const from = fromDate ? parseDateOnly(fromDate) : null;
      if (from && !Number.isNaN(from.getTime())) qs.set("from", from.toISOString());
      const to = endOfLocalDayIso(toDate);
      if (to) qs.set("to", to);
      if (flaggedOnly) qs.set("flagged", "true");
      const res = await fetchWithAuth(
        `/client-ai/admin/sessions?${qs.toString()}`,
        { skipOrgIdInjection: !orgFilter },
      );
      if (seq !== readSeq.current) return;
      if (res.status === 401) {
        void navigateTo("/login", { replace: true });
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as {
        data: SessionListRow[];
        pagination: { total: number; limit: number; offset: number };
      };
      if (seq !== readSeq.current) return;
      setRows(body.data ?? []);
      setTotal(body.pagination?.total ?? 0);
    } catch {
      if (seq === readSeq.current) setLoadError(true);
    } finally {
      if (seq === readSeq.current) setLoading(false);
    }
  }, [orgFilter, userFilter, fromDate, toDate, flaggedOnly, offset]);

  // For answers that come late: reads the list with the filters in force then.
  const reloadList = useRef<() => void>(() => {});
  useEffect(() => {
    reloadList.current = () => void loadSessions();
    void loadSessions();
  }, [loadSessions]);

  // Only the open session's answer is shown: a late one belongs to the session before.
  const detailSeq = useRef(0);
  const loadDetail = useCallback(async (sessionId: string) => {
    const seq = ++detailSeq.current;
    try {
      setDetailLoading(true);
      const res = await fetchWithAuth(`/client-ai/admin/sessions/${sessionId}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as SessionDetail;
      if (seq === detailSeq.current) setDetail(body);
    } catch {
      if (seq === detailSeq.current) setDetail(null);
    } finally {
      if (seq === detailSeq.current) setDetailLoading(false);
    }
  }, []);

  // An answer about one session must not touch the session, or the question, opened meanwhile.
  const openId = useRef(detailId);
  useEffect(() => {
    openId.current = detailId;
    setDetail(null);
    setFlagOpen(false);
    setFlagReason("");
    setUnflagOpen(false);
    if (detailId) void loadDetail(detailId);
    else detailSeq.current += 1;
  }, [detailId, loadDetail]);

  const openDetail = (sessionId: string) => {
    window.location.hash = sessionHash(sessionId);
    setDetailId(sessionId);
  };
  const closeDetail = () => {
    replaceUrl(`${window.location.pathname}${window.location.search}#sessions`);
    setDetailId(null);
  };

  const flagSession = async () => {
    if (!detailId || mutating) return;
    setMutating(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/client-ai/admin/sessions/${detailId}/flag`, {
            method: "POST",
            // flagSessionSchema: reason is string-or-absent (null is rejected).
            body: JSON.stringify(
              flagReason.trim() ? { reason: flagReason.trim() } : {},
            ),
          }),
        errorFallback: t("sessionsTab.errors.flag"),
        successMessage: t("sessionsTab.messages.flagged"),
        onUnauthorized: () => void navigateTo("/login", { replace: true }),
      });
      if (openId.current === detailId) {
        setFlagOpen(false);
        setFlagReason("");
        void loadDetail(detailId);
      }
      reloadList.current();
    } catch (err) {
      handleActionError(err, t("sessionsTab.errors.flag"));
    } finally {
      setMutating(false);
    }
  };

  const unflagSession = async () => {
    if (!detailId || mutating) return;
    setMutating(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/client-ai/admin/sessions/${detailId}/flag`, {
            method: "DELETE",
          }),
        errorFallback: t("sessionsTab.errors.unflag"),
        successMessage: t("sessionsTab.messages.unflagged"),
        onUnauthorized: () => void navigateTo("/login", { replace: true }),
      });
      if (openId.current === detailId) {
        setUnflagOpen(false);
        void loadDetail(detailId);
      }
      reloadList.current();
    } catch (err) {
      handleActionError(err, t("sessionsTab.errors.unflag"));
    } finally {
      setMutating(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Filter bar */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs">
          {t("common:labels.organization")}
          <select
            value={orgFilter}
            onChange={(e) => {
              setOrgFilter(e.target.value);
              setOffset(0);
            }}
            className="mt-0.5 block rounded-md border bg-background px-2 py-1.5 text-sm"
            data-testid="ai-office-sessions-org"
          >
            <option value="">{t("sessionsTab.allOrganizations")}</option>
            {orgOptions.map((o) => (
              <option key={o.orgId} value={o.orgId}>
                {o.orgName}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs">
          {t("common:labels.user")}
          <select
            value={userFilter}
            onChange={(e) => {
              setUserFilter(e.target.value);
              setOffset(0);
            }}
            disabled={!orgFilter}
            className="mt-0.5 block rounded-md border bg-background px-2 py-1.5 text-sm disabled:opacity-50"
            data-testid="ai-office-sessions-user"
          >
            <option value="">{t("sessionsTab.allUsers")}</option>
            {orgUsers.map((u) => (
              <option key={u.id} value={u.id}>
                {u.email}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs">
          {t("sessionsTab.from")}
          <input
            type="date"
            value={fromDate}
            onChange={(e) => {
              setFromDate(e.target.value);
              setOffset(0);
            }}
            className="mt-0.5 block rounded-md border bg-background px-2 py-1.5 text-sm"
            data-testid="ai-office-sessions-from"
          />
        </label>
        <label className="text-xs">
          {t("sessionsTab.to")}
          <input
            type="date"
            value={toDate}
            onChange={(e) => {
              setToDate(e.target.value);
              setOffset(0);
            }}
            className="mt-0.5 block rounded-md border bg-background px-2 py-1.5 text-sm"
            data-testid="ai-office-sessions-to"
          />
        </label>
        <label className="flex items-center gap-2 pb-1.5 text-sm text-muted-foreground">
          <input
            type="checkbox"
            checked={flaggedOnly}
            onChange={(e) => {
              setFlaggedOnly(e.target.checked);
              setOffset(0);
            }}
            className="rounded border-border"
            data-testid="ai-office-sessions-flagged"
          />
          {t("sessionsTab.flaggedOnly")}
        </label>
      </div>

      {orgsFailed && (
        <ReadFailed
          variant="warning"
          message={t("sessionsTab.errors.organizations")}
          onRetry={reloadOrgs}
          testId="ai-office-sessions-orgs-failed"
          retryTestId="ai-office-sessions-orgs-retry"
        />
      )}
      {usersRead.error && (
        <ReadFailed
          variant="warning"
          message={t("sessionsTab.errors.users")}
          onRetry={usersRead.reload}
          testId="ai-office-sessions-users-failed"
        />
      )}

      {/* Session table */}
      <div className="rounded-lg border bg-card">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
          </div>
        ) : loadError ? (
          <div
            className="p-6 text-sm text-muted-foreground"
            data-testid="ai-office-sessions-load-error"
          >
            {t("sessionsTab.errors.load")}{" "}
            <button
              type="button"
              className="text-primary underline"
              onClick={() => void loadSessions()}
            >
              {t("common:actions.retry")}
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-2">
                    {t("sessionsTab.columns.started")}
                  </th>
                  <th className="px-4 py-2">
                    {t("common:labels.organization")}
                  </th>
                  <th className="px-4 py-2">{t("common:labels.user")}</th>
                  <th className="px-4 py-2">
                    {t("sessionsTab.columns.title")}
                  </th>
                  <th className="px-4 py-2 text-right">
                    {t("sessionsTab.columns.turns")}
                  </th>
                  <th className="px-4 py-2 text-right">
                    {t("sessionsTab.columns.cost")}
                  </th>
                  <th className="px-4 py-2">
                    {t("sessionsTab.columns.flagged")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => (
                  <tr
                    key={s.id}
                    onClick={() => openDetail(s.id)}
                    className={`cursor-pointer border-b last:border-0 hover:bg-muted/20 ${s.flaggedAt ? "border-l-2 border-l-amber-500" : ""}`}
                    data-testid={`ai-office-session-row-${s.id}`}
                  >
                    <td className="px-4 py-2.5 text-xs text-muted-foreground">
                      {formatTime(s.startedAt)}
                    </td>
                    <td className="px-4 py-2.5">{s.orgName ?? "—"}</td>
                    <td className="px-4 py-2.5">{s.userEmail ?? "—"}</td>
                    <td className="max-w-[220px] truncate px-4 py-2.5">
                      <HashLink
                        hash={sessionHash(s.id)}
                        onClick={(e) => e.stopPropagation()}
                        className={ENTITY_LINK_CLASS}
                      >
                        <span className="min-w-0 truncate">
                          {s.title ||
                            (s.transcriptPurgedAt
                              ? t("transcriptRetention.removedLabel")
                              : t("sessionsTab.untitled"))}
                        </span>
                      </HashLink>
                    </td>
                    <td className="px-4 py-2.5 text-right">{s.turnCount}</td>
                    <td className="px-4 py-2.5 text-right">
                      {formatCost(s.totalCostCents)}
                    </td>
                    <td className="px-4 py-2.5">
                      {s.flaggedAt ? (
                        <span
                          className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400"
                          title={s.flagReason || t("sessionsTab.flagged")}
                        >
                          <Flag className="h-3 w-3" />{" "}
                          {t("sessionsTab.flagged")}
                        </span>
                      ) : null}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td
                      colSpan={7}
                      className="px-4 py-8 text-center text-muted-foreground"
                    >
                      {t("sessionsTab.empty")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
        {/* Pagination */}
        {!loading && !loadError && total > 0 && (
          <div className="flex items-center justify-between border-t px-4 py-2 text-xs text-muted-foreground">
            <span>
              {t("sessionsTab.pagination", {
                from: offset + 1,
                to: Math.min(offset + PAGE_SIZE, total),
                total,
              })}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
                disabled={offset === 0}
                className="inline-flex items-center gap-1 rounded-md border px-2 py-1 hover:bg-muted disabled:opacity-50"
                data-testid="ai-office-sessions-prev"
              >
                <ChevronLeft className="h-3.5 w-3.5" /> {t("sessionsTab.prev")}
              </button>
              <button
                type="button"
                onClick={() => setOffset(offset + PAGE_SIZE)}
                disabled={offset + PAGE_SIZE >= total}
                className="inline-flex items-center gap-1 rounded-md border px-2 py-1 hover:bg-muted disabled:opacity-50"
                data-testid="ai-office-sessions-next"
              >
                {t("common:actions.next")}{" "}
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Transcript drawer */}
      {detailId && (
        <Dialog
          open
          onClose={closeDetail}
          title={t("sessionsTab.transcriptTitle")}
          maxWidth="4xl"
          alignTop
          className="flex max-h-[90vh] flex-col p-6"
        >
          {detailLoading && (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            </div>
          )}
          {!detailLoading && !detail && (
            <p
              className="text-sm text-muted-foreground"
              data-testid="ai-office-session-detail-error"
            >
              {t("sessionsTab.errors.loadTranscript")}
            </p>
          )}
          {detail && (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold">
                    {detail.session.title ||
                      (detail.session.transcriptPurgedAt
                        ? t("transcriptRetention.removedLabel")
                        : t("sessionsTab.untitledSession"))}
                  </h2>
                  <p className="text-sm text-muted-foreground">
                    {detail.session.orgName ?? "—"} ·{" "}
                    {detail.session.userEmail ?? "—"} · {detail.session.model} ·{" "}
                    {formatCost(detail.session.totalCostCents)} ·{" "}
                    {t("sessionsTab.tokenCounts", {
                      input: detail.session.totalInputTokens,
                      output: detail.session.totalOutputTokens,
                    })}
                  </p>
                  {detail.session.flagReason && (
                    <p
                      className="mt-1 text-sm text-amber-700 dark:text-amber-400"
                      data-testid="ai-office-session-flag-reason"
                    >
                      {t("sessionsTab.flagReason", {
                        reason: detail.session.flagReason,
                      })}
                    </p>
                  )}
                </div>
                <div className="flex gap-2">
                  {detail.session.flaggedAt ? (
                    <button
                      type="button"
                      onClick={() => setUnflagOpen(true)}
                      className="inline-flex items-center gap-1 rounded-md border px-2 py-1.5 text-sm hover:bg-muted"
                      data-testid="ai-office-session-unflag"
                    >
                      <FlagOff className="h-4 w-4" /> {t("sessionsTab.unflag")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setFlagOpen(true)}
                      className="inline-flex items-center gap-1 rounded-md border border-amber-500/50 px-2 py-1.5 text-sm text-amber-700 hover:bg-amber-500/10 dark:text-amber-400"
                      data-testid="ai-office-session-flag"
                    >
                      <Flag className="h-4 w-4" /> {t("sessionsTab.flag")}
                    </button>
                  )}
                </div>
              </div>

              <div className="mt-4 flex-1 space-y-4 overflow-y-auto pr-1">
                {/* Messages with redaction badges + workbook-context chips */}
                <div className="space-y-2">
                  {detail.messages.map((m) => {
                    const redactions = Object.entries(m.redactionCounts ?? {});
                    const chips = workbookChips(m);
                    return (
                      <div
                        key={m.id}
                        className={`rounded-md border p-3 ${m.role === "user" ? "bg-muted/30" : "bg-card"}`}
                      >
                        <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span className="font-semibold uppercase tracking-wide">
                            {m.role}
                          </span>
                          <span>{formatTime(m.createdAt)}</span>
                          {chips.map((chip) => (
                            <span
                              key={chip}
                              className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-sky-700 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-400"
                            >
                              {chip}
                            </span>
                          ))}
                          {redactions.map(([type, count]) => (
                            <span
                              key={type}
                              className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-400"
                              data-testid={`ai-office-redaction-${type}`}
                            >
                              {t("sessionsTab.redacted", { type, count })}
                            </span>
                          ))}
                        </div>
                        {m.content && (
                          <p className="whitespace-pre-wrap text-sm">
                            {m.content}
                          </p>
                        )}
                      </div>
                    );
                  })}
                  {detail.messages.length === 0 &&
                    (detail.session.transcriptPurgedAt ? (
                      <TranscriptPurgedNotice
                        purgedAt={detail.session.transcriptPurgedAt}
                        testId="ai-office-session-transcript-purged"
                      />
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        {t("sessionsTab.noMessages")}
                      </p>
                    ))}
                </div>

                {/* Tool approval trail */}
                {detail.toolExecutions.length > 0 && (
                  <div>
                    <h4 className="mb-2 text-sm font-semibold">
                      {t("sessionsTab.approvalTrail")}
                    </h4>
                    <div className="space-y-2">
                      {detail.toolExecutions.map((execution) => (
                        <div
                          key={execution.id}
                          className="rounded-md border p-3 text-sm"
                          data-testid={`ai-office-tool-exec-${execution.id}`}
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-xs">
                              {execution.toolName}
                            </span>
                            <ToolStatusBadge status={execution.status} />
                            {typeof (execution.toolInput as { range?: unknown } | null)
                              ?.range === "string" && (
                              <span className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
                                {(execution.toolInput as { range: string }).range}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-xs text-muted-foreground">
                            {t("sessionsTab.requestedAt", {
                              time: formatTime(execution.createdAt),
                            })}
                            {execution.approvedAt &&
                              ` · ${t("sessionsTab.approvedAt", { time: formatTime(execution.approvedAt) })}`}
                            {execution.completedAt &&
                              ` · ${execution.status === "rejected" ? t("sessionsTab.rejectedAt", { time: formatTime(execution.completedAt) }) : execution.status === "refused" ? t("sessionsTab.stoppedAt", { time: formatTime(execution.completedAt) }) : t("sessionsTab.appliedAt", { time: formatTime(execution.completedAt) })}`}
                            {execution.durationMs != null && ` · ${execution.durationMs}ms`}
                          </p>
                          {execution.errorMessage && (
                            <p className="mt-1 text-xs text-destructive">
                              {execution.errorMessage}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </Dialog>
      )}

      {/* Flag dialog (reason prompt) */}
      <Dialog
        open={flagOpen}
        onClose={() => setFlagOpen(false)}
        title={t("sessionsTab.flagDialog.title")}
        maxWidth="md"
        className="p-6"
      >
        <h3 className="text-lg font-semibold">
          {t("sessionsTab.flagDialog.title")}
        </h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {t("sessionsTab.flagDialog.description")}
        </p>
        <label className="mt-3 block text-sm">
          <span className="text-muted-foreground">
            {t("sessionsTab.flagDialog.reason")}
          </span>
          <textarea
            value={flagReason}
            onChange={(e) => setFlagReason(e.target.value)}
            rows={3}
            maxLength={1000}
            className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
            data-testid="ai-office-flag-reason"
          />
        </label>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => setFlagOpen(false)}
            className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
          >
            {t("common:actions.cancel")}
          </button>
          <button
            type="button"
            onClick={() => void flagSession()}
            disabled={mutating}
            className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
            data-testid="ai-office-flag-confirm"
          >
            {mutating
              ? t("sessionsTab.flagDialog.flagging")
              : t("sessionsTab.flagDialog.title")}
          </button>
        </div>
      </Dialog>

      {/* Unflag confirm */}
      <ConfirmDialog
        open={unflagOpen}
        onClose={() => setUnflagOpen(false)}
        onConfirm={() => void unflagSession()}
        title={t("sessionsTab.unflagDialog.title")}
        message={t("sessionsTab.unflagDialog.message")}
        confirmLabel={t("sessionsTab.unflag")}
        variant="warning"
        isLoading={mutating}
        confirmTestId="ai-office-unflag-confirm"
      />
    </div>
  );
}
