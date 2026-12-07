/**
 * Saved filters the conversion to device groups leaves unconverted (#13184
 * contract C10, spec decision 2): each with its reason, a JSON download and
 * "Open in editor" on the Devices list. Removed with `saved_filters` (W6b).
 *
 * Hidden when the list is empty, and for a caller the route refuses (403 or
 * 404): nothing to act on is not an error.
 */
import { useCallback, useEffect, useState } from "react";
import { Download, ListFilter } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { FilterConditionGroup } from "@breeze/shared";
import "../../lib/i18n";
import { fetchWithAuth } from "@/stores/auth";
import { useOrgStore } from "@/stores/orgStore";
import { asList } from "@/lib/asList";
import { encodeFilterToHash } from "./filterUrl";

/** Mirrors `SavedFilterSkipReason` in apps/api/src/jobs/savedFilterConversion.ts. */
export const UNCONVERTED_REASONS = [
  "invalid_json",
  "invalid_filter",
  "partner_group_reference",
  "cycle",
  "id_conflict",
  "evaluation_failed",
  "classification_failed",
] as const;
type UnconvertedReason = (typeof UNCONVERTED_REASONS)[number];

interface UnconvertedSavedFilter {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  conditions: unknown;
  reason: string;
  details: string[];
}

const HIDDEN_STATUSES = new Set([403, 404]);

/**
 * Additive fields beside `data`. Absent reads as the complete list:
 * `truncated: false`, `retryStateAvailable: true`.
 */
interface ListCompleteness {
  /** More saved filters exist than the server examined. */
  truncated: boolean;
  /** False when the retry state could not be read, so rows that failed evaluation may be missing. */
  retryStateAvailable: boolean;
}

const COMPLETE: ListCompleteness = { truncated: false, retryStateAvailable: true };

function readCompleteness(body: unknown): ListCompleteness {
  if (!body || typeof body !== "object") return COMPLETE;
  const { truncated, retryStateAvailable } = body as Record<string, unknown>;
  return {
    truncated: truncated === true,
    retryStateAvailable: retryStateAvailable !== false,
  };
}

function isConditionGroup(value: unknown): value is FilterConditionGroup {
  if (!value || typeof value !== "object") return false;
  const group = value as { operator?: unknown; conditions?: unknown };
  return (group.operator === "AND" || group.operator === "OR") && Array.isArray(group.conditions) && group.conditions.length > 0;
}

function downloadHref(row: UnconvertedSavedFilter): string {
  const content = JSON.stringify({ id: row.id, name: row.name, description: row.description, conditions: row.conditions }, null, 2);
  return `data:application/json;charset=utf-8,${encodeURIComponent(content)}`;
}

export function UnconvertedSavedFilters() {
  const { t } = useTranslation("devices");
  const organizations = useOrgStore((s) => s.organizations);
  const [rows, setRows] = useState<UnconvertedSavedFilter[]>([]);
  const [completeness, setCompleteness] = useState<ListCompleteness>(COMPLETE);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const load = useCallback(async (isActive: () => boolean) => {
    try {
      const response = await fetchWithAuth("/device-groups/unconverted-saved-filters");
      if (!isActive()) return;
      if (HIDDEN_STATUSES.has(response.status)) {
        setRows([]);
        setCompleteness(COMPLETE);
        setFailed(false);
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body: unknown = await response.json();
      if (!isActive()) return;
      const list = asList<UnconvertedSavedFilter>(body, "data");
      setRows(list.filter((row) => typeof row?.id === "string"));
      setCompleteness(readCompleteness(body));
      setFailed(false);
    } catch {
      if (isActive()) setFailed(true);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void load(() => active);
    return () => { active = false; };
  }, [load, attempt]);

  if (failed) {
    return (
      <div data-testid="unconverted-saved-filters-error" role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
        <span>{t("unconvertedFilters.loadFailed")}</span>{" "}
        <button type="button" onClick={() => setAttempt((n) => n + 1)} className="font-medium underline">
          {t("unconvertedFilters.retry")}
        </button>
      </div>
    );
  }
  if (rows.length === 0) return null;

  const reasonText = (reason: string) =>
    (UNCONVERTED_REASONS as readonly string[]).includes(reason)
      ? t(/* i18n-dynamic */ `unconvertedFilters.reasons.${reason as UnconvertedReason}`)
      : t("unconvertedFilters.reasons.unknown");

  return (
    <section data-testid="unconverted-saved-filters" aria-labelledby="unconverted-saved-filters-title" className="rounded-lg border bg-card p-6 shadow-xs">
      <h2 id="unconverted-saved-filters-title" className="text-base font-semibold">
        {t("unconvertedFilters.title", { count: rows.length })}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">{t("unconvertedFilters.intro")}</p>
      <ul className="mt-4 divide-y">
        {rows.map((row) => {
          const orgName = organizations.length > 1 ? organizations.find((org) => org.id === row.orgId)?.name : undefined;
          const editable = isConditionGroup(row.conditions);
          return (
            <li key={row.id} data-testid={`unconverted-saved-filter-${row.id}`} className="flex flex-col gap-3 py-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0">
                <p className="text-sm font-medium">
                  {row.name}
                  {orgName && <span className="ml-2 text-xs font-normal text-muted-foreground">{orgName}</span>}
                </p>
                {row.description && <p className="text-xs text-muted-foreground">{row.description}</p>}
                <p className="mt-1 text-sm text-muted-foreground">{reasonText(row.reason)}</p>
                {row.details.length > 0 && (
                  <ul className="mt-1 list-disc pl-4 text-xs text-muted-foreground">
                    {row.details.map((detail, index) => <li key={`${row.id}-${index}`} className="break-words">{detail}</li>)}
                  </ul>
                )}
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {editable && (
                  <a
                    href={`/devices#${encodeFilterToHash(row.conditions as FilterConditionGroup)}`}
                    data-testid={`unconverted-saved-filter-open-${row.id}`}
                    className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition hover:bg-muted"
                  >
                    <ListFilter className="h-4 w-4" aria-hidden="true" />
                    {t("unconvertedFilters.openInEditor")}
                  </a>
                )}
                <a
                  href={downloadHref(row)}
                  download={`saved-filter-${row.id}.json`}
                  data-testid={`unconverted-saved-filter-download-${row.id}`}
                  className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium transition hover:bg-muted"
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  {t("unconvertedFilters.download")}
                </a>
              </div>
            </li>
          );
        })}
      </ul>
      {completeness.truncated && (
        <p data-testid="unconverted-saved-filters-truncated" className="mt-3 text-sm text-muted-foreground">
          {t("unconvertedFilters.truncated")}
        </p>
      )}
      {!completeness.retryStateAvailable && (
        <p data-testid="unconverted-saved-filters-retry-state-unavailable" className="mt-3 text-sm text-muted-foreground">
          {t("unconvertedFilters.retryStateUnavailable")}
        </p>
      )}
    </section>
  );
}
