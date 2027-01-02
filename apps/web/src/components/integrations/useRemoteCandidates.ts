import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useStableT } from "@/lib/i18n/useStableT";
import { fetchWithAuth } from "../../stores/auth";
import { handleActionError, runAction } from "../../lib/runAction";
import { ACCOUNTING_PROVIDER_NAMES, accountingPath, type AccountingProviderId } from "../../lib/accountingProviders";
import type { MappingEntityType, RemoteCandidate } from "./accountingMappingTypes";

/** Long enough that per-keystroke typing doesn't hammer a real QuickBooks API
 *  (every candidate search is an outbound QBO call), short enough to feel live. */
const SEARCH_DEBOUNCE_MS = 300;
/** A one-character query matches most of a company file — not worth a round trip. */
const MIN_SEARCH_LENGTH = 2;

/** The same normalisation the API's `normalizeMatchValue` applies (Xero W03):
 *  NFKC, trim, collapse internal whitespace runs, then lower-case with a fixed
 *  locale so the comparison never depends on the viewer's browser locale. */
const normalizeName = (s: string) =>
  s.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");

/** What was typed and found in the provider for one row. */
export interface CandidateSearch {
  term: string;
  candidates: RemoteCandidate[] | null;
  searching: boolean;
  /** Every record found for the row so far, by id: a chosen one keeps its name when another search runs. */
  names: Readonly<Record<string, RemoteCandidate>>;
}

const NOTHING: CandidateSearch = { term: "", candidates: null, searching: false, names: {} };

/**
 * The live provider lookups of all rows. Held beside the list and not in its
 * rows: a row that leaves the page or the search keeps what was typed and
 * found, and a row that is drawn twice (table and phone card) asks once.
 */
export function useRemoteCandidates({ provider, onExactMatch, onUnauthorized }: {
  provider: AccountingProviderId;
  /** A seeded search found exactly one record with the seeded name. */
  onExactMatch(rowId: string, remoteId: string): void;
  onUnauthorized?: () => void;
}) {
  const { t } = useTranslation("integrations");
  const providerName = ACCOUNTING_PROVIDER_NAMES[provider];
  const stableT = useStableT(t);
  const [searches, setSearches] = useState<Record<string, CandidateSearch>>({});
  const latest = useRef({ onExactMatch, onUnauthorized });
  latest.current = { onExactMatch, onUnauthorized };
  // The newest search of each row, and its timer while it waits.
  const turns = useRef(new Map<string, { turn: number; seeded: boolean; timer: ReturnType<typeof setTimeout> | undefined }>());

  useEffect(() => {
    const running = turns.current;
    return () => {
      for (const entry of running.values()) {
        clearTimeout(entry.timer);
        entry.turn += 1;
      }
    };
  }, []);

  const patch = useCallback((rowId: string, next: Partial<CandidateSearch>) => {
    setSearches((prev) => ({ ...prev, [rowId]: { ...(prev[rowId] ?? NOTHING), ...next } }));
  }, []);

  /** Types into the search of a row. `seeded`: the term is the name of a record that exists, to be chosen when found. */
  const search = useCallback((rowId: string, entityType: MappingEntityType, term: string, seeded = false) => {
    const entry = turns.current.get(rowId) ?? { turn: 0, seeded: false, timer: undefined };
    turns.current.set(rowId, entry);
    clearTimeout(entry.timer);
    const turn = ++entry.turn;
    entry.seeded = seeded;
    const isNewest = () => entry.turn === turn;
    const q = term.trim();
    if (q.length < MIN_SEARCH_LENGTH) {
      patch(rowId, { term, candidates: null, searching: false });
      return;
    }
    patch(rowId, { term, searching: true });
    const ask = async () => {
      let found: RemoteCandidate[] = [];
      try {
        const res = await runAction<{ data: RemoteCandidate[] }>({
          request: () =>
            fetchWithAuth(accountingPath(provider, `/remote-candidates?entityType=${entityType}&q=${encodeURIComponent(q)}`)),
          errorFallback: stableT("accountingMapping.failedToSearchCandidates", { provider: providerName }),
          suppressErrorToast: () => !isNewest(),
          onUnauthorized: () => latest.current.onUnauthorized?.(),
        });
        found = res.data;
      } catch (err) {
        // Keeps the row usable (the suggested option is still there) instead of
        // wedging it behind a permanent spinner.
        if (isNewest()) handleActionError(err, stableT("accountingMapping.failedToSearchCandidates", { provider: providerName }));
      }
      if (!isNewest()) return;
      setSearches((prev) => {
        const before = prev[rowId] ?? NOTHING;
        const names = { ...before.names, ...Object.fromEntries(found.map((c) => [c.id, c])) };
        return { ...prev, [rowId]: { ...before, candidates: found, searching: false, names } };
      });
      if (!entry.seeded) return;
      const wanted = normalizeName(term);
      const exact = found.filter((c) => normalizeName(c.displayName) === wanted);
      if (exact.length === 1) latest.current.onExactMatch(rowId, exact[0]!.id);
    };
    entry.timer = setTimeout(() => void ask(), SEARCH_DEBOUNCE_MS);
  }, [patch, provider, providerName, stableT]);

  /** The row was decided, or a record was chosen for it: a seeded search that still runs must not choose another. */
  const keepChoice = useCallback((rowId: string) => {
    const entry = turns.current.get(rowId);
    if (entry) entry.seeded = false;
  }, []);

  return { keepChoice, searchOf: (rowId: string): CandidateSearch => searches[rowId] ?? NOTHING, search };
}
