import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { usePermissions } from "../../lib/permissions";
import { useJwtClaims } from "../../lib/authScope";
import { runAction, handleActionError, ActionError } from "../../lib/runAction";
import { showToast } from "../shared/Toast";
import { useHashState } from "@/lib/useHashState";
import { parseHashGrammar } from "@/lib/hashParams";
import { OverflowTabs, overflowPanelId, overflowTabId } from "../shared/OverflowTabs";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import ReadFailed from "../shared/ReadFailed";
import { useUnsavedForm } from "../settings/unsavedForms";
import { StateRegion, loadErrorFromThrown, type LoadError } from "../shared/states";
import { AccountingMappingList } from "./AccountingMappingList";
import type { MappingConfidence, MappingEntityType, MappingLinkStatus, MappingProposal, MappingSyncStatus } from "./accountingMappingTypes";
import { useRemoteCandidates } from "./useRemoteCandidates";
import {
  ACCOUNTING_PROVIDER_NAMES,
  accountingPath,
  type AccountingProviderId,
} from "../../lib/accountingProviders";

type MappingDecision = "confirmed" | "create_new" | "unlinked";

interface CuratedMapping {
  confidence: MappingConfidence;
  proposedRemoteName: string | null;
  breezeEntityType: MappingEntityType;
  breezeEntityId: string;
  remoteEntityType: "Customer" | "Item";
  remoteEntityId: string | null;
  linkStatus: MappingLinkStatus;
  syncStatus: MappingSyncStatus;
  lastSyncedAt: string | null;
  lastError: string | null;
}

interface RemoteIncomeAccount {
  id: string;
  displayName: string;
  accountType: string;
  /** Optional: QBO omits AccountSubType on some accounts, and the API passes
   *  the field through as-is (RemoteIncomeAccount in services/accounting/types.ts). */
  accountSubType?: string;
}

/**
 * Cleans a remote provider's record name into a search-box seed (Xero W03,
 * duplicate-name link flow). Strips angle brackets (Xero stores contact names
 * with `<`/`>` stripped), collapses whitespace runs, trims, then truncates to
 * at most 255 UTF-16 code units without splitting a surrogate pair — the
 * route's `q` param is `z.string().max(255)`.
 */
function seedSearchTerm(name: string): string {
  const cleaned = name.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
  if (cleaned.length <= 255) return cleaned;
  let end = 255;
  // Don't split a surrogate pair: if the code unit just before the cut is a
  // high surrogate (0xD800–0xDBFF), back off one more so its low surrogate
  // partner stays attached.
  const before = cleaned.charCodeAt(end - 1);
  if (before >= 0xd800 && before <= 0xdbff) end -= 1;
  return cleaned.slice(0, end);
}

/** Settle poll after a decision lost the sync lock to the worker (#7386). */
const SETTLE_POLL_INTERVAL_MS = 1000;
const SETTLE_POLL_ATTEMPTS = 15;

// This workbench is nested two levels down (Integrations → Accounting →
// <provider>), and IntegrationsPage owns the single URL hash. Its tab ids are
// therefore namespaced with the provider's accounting sub-tab id they live
// under (`quickbooks-customers`, `xero-items`, …), which is the prefix
// IntegrationsPage.parseHash routes on to keep the page on Accounting/<provider>.
// Renaming these away from the `<provider>-` prefix would send the page back to
// its fallback tab on every tab click.
type WorkbenchTab = `${AccountingProviderId}-customers` | `${AccountingProviderId}-items`;

const NO_PROPOSALS: MappingProposal[] = [];

interface Props {
  provider: AccountingProviderId;
  onUnauthorized?: () => void;
  /** Current saved income account (from the parent's connection status), or
   *  null if none is set yet. Item creation/sync in QuickBooks requires one. */
  defaultIncomeAccountRef: string | null;
  /** Called after a successful income-account save so the parent's status
   *  (rendered elsewhere on the page) updates without a full page reload. */
  onSettingsChanged?: (settings: { defaultIncomeAccountRef: string | null }) => void;
  /** Where this provider's income account is edited (settings rule 1). "settings" = the
   *  connection's settings step owns it (providers with `features.settingsOptions`):
   *  the workbench shows no picker, never fetches /income-accounts, and points there. */
  incomeAccountHome?: "workbench" | "settings";
}

export default function AccountingMappingWorkbench({
  provider,
  onUnauthorized,
  defaultIncomeAccountRef,
  onSettingsChanged,
  incomeAccountHome = "workbench",
}: Props) {
  const { t } = useTranslation("integrations");
  const providerName = ACCOUNTING_PROVIDER_NAMES[provider];
  const customersTab: WorkbenchTab = `${provider}-customers`;
  const itemsTab: WorkbenchTab = `${provider}-items`;
  const tabs = useMemo<readonly WorkbenchTab[]>(() => [customersTab, itemsTab], [customersTab, itemsTab]);

  /**
   * (PR review finding): every mutating control in this
   * workbench drives a route that now requires `accounting:manage` — Save
   * income account (PATCH /settings), Confirm/Create/Unlink (PUT /mappings)
   * and Sync now (POST /mappings/sync). Disable them without the grant so a
   * read-only caller sees an inert control instead of a 403. Loading proposals
   * and switching tabs are reads and stay operable. UX only — every route
   * re-checks server-side.
   *
   * A mapping write asks for the right to change the record it maps as well:
   * organizations:write for a customer, catalog:write for an item
   * (`requireMappingWrite` in routes/accounting/index.ts). System scope needs
   * no role for any of them.
   */
  const { can } = usePermissions();
  const jwt = useJwtClaims();
  const isSystem = jwt.status === "resolved" && jwt.claims.scope === "system";
  const canManageAccounting = isSystem || can("accounting", "manage");
  // The lists keep their search, filter, order and page behind the tab (`#xero-items&items.q=…`).
  const [tab, setTab] = useHashState<WorkbenchTab>(customersTab, (hash) => (parseHashGrammar(hash, tabs).tab as WorkbenchTab | null) ?? undefined);
  const entityType: MappingEntityType = tab === itemsTab ? "catalog_item" : "org";
  const canWriteMapping =
    isSystem || (canManageAccounting && (entityType === "org" ? can("organizations", "write") : can("catalog", "write")));

  const [proposals, setProposals] = useState<MappingProposal[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  // Per-row settle-poll generation: a new action on the row (or leaving the
  // tab) bumps it, and any older poll for that row stops on its next tick.
  const settleEpochRef = useRef<Record<string, number>>({});
  const supersedeSettlePolls = (id?: string) => {
    const epochs = settleEpochRef.current;
    if (id) {
      epochs[id] = (epochs[id] ?? 0) + 1;
      return;
    }
    for (const key of Object.keys(epochs)) epochs[key] += 1;
  };
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [remoteSelection, setRemoteSelection] = useState<Record<string, string>>({});
  const [rowBusy, setRowBusy] = useState<Record<string, boolean>>({});
  const [rowError, setRowError] = useState<Record<string, string | null>>({});

  const [incomeAccounts, setIncomeAccounts] = useState<RemoteIncomeAccount[] | null>(null);
  const [incomeAccountRef, setIncomeAccountRef] = useState<string>(defaultIncomeAccountRef ?? "");
  const [savedIncomeAccountRef, setSavedIncomeAccountRef] = useState<string | null>(
    defaultIncomeAccountRef,
  );
  const [savingIncomeAccount, setSavingIncomeAccount] = useState(false);
  useUnsavedForm(
    incomeAccountRef !== (savedIncomeAccountRef ?? "")
      // A record chosen and not confirmed. The choices of the other tab wait there, without their rows.
      || Object.entries(remoteSelection).some(([id, chosen]) => {
        const row = proposals?.find((proposal) => proposal.breezeEntityId === id);
        return !row || chosen !== (row.proposedRemoteId ?? "");
      }),
  );
  /** Keyed by breezeEntityId: the remote name from a rejected duplicate_name
   *  sync, put into that row's search box; the hint goes once the row moves. */
  const [searchSeed, setSearchSeed] = useState<Record<string, string>>({});

  // Keep the saved/pending income account in step with the prop (Xero W03):
  // when the settings step owns it, a save made there must re-enable "Create
  // new" here without a full reload. Previously read once at mount only.
  useEffect(() => {
    setSavedIncomeAccountRef(defaultIncomeAccountRef);
    setIncomeAccountRef(defaultIncomeAccountRef ?? "");
  }, [defaultIncomeAccountRef]);

  function switchTab(next: WorkbenchTab) {
    // Home and End also land on the open tab: its loaded mappings stay.
    if (next === tab) return;
    // What stands behind the tab belongs to the lists of this page and stays.
    window.location.hash = [next, ...window.location.hash.replace(/^#/, "").split("&").slice(1)].join("&");
    setTab(next);
  }

  // Back and Forward change the tab too: what was loaded belongs to the tab before.
  const openTabRef = useRef(tab);
  // Every change of tab and every load takes the next number. Only the load that
  // still holds the newest one writes rows, speaks up or ends the loading mark.
  const turnRef = useRef(0);
  // The rows that got an answer of their own since the newest load started: what that load read may be older.
  const answeredRef = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (openTabRef.current === tab) return;
    openTabRef.current = tab;
    turnRef.current += 1;
    setLoading(false);
    setLoadError(null);
    supersedeSettlePolls();
    setProposals(null);
    setRowError({});
  }, [tab]);

  // Falls back to the proposal's own pre-filled suggested candidate the same
  // way the select's displayed value does (see `remoteValue` below) — a row
  // whose select is showing a suggested match without the operator touching
  // it must still be confirmable, not stuck disabled until they redundantly
  // re-pick the value already on screen.
  function remoteIdFor(p: MappingProposal): string {
    const selected = remoteSelection[p.breezeEntityId];
    if (selected !== undefined) return selected;
    return p.proposedRemoteId ?? "";
  }

  const selectRemote = (id: string, remoteId: string) => setRemoteSelection((prev) => ({ ...prev, [id]: remoteId }));
  // What the proposal says anyway is no choice. Taken out while its row is here:
  // behind the other tab there is nothing to compare it with.
  useEffect(() => {
    const proposed = new Map(proposals?.map((row) => [row.breezeEntityId, row.proposedRemoteId ?? ""]));
    setRemoteSelection((prev) => {
      const kept = Object.entries(prev).filter(([id, chosen]) => proposed.get(id) !== chosen);
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
    });
  }, [proposals, remoteSelection]);
  const remote = useRemoteCandidates({ provider, onExactMatch: selectRemote, onUnauthorized });

  async function load() {
    const turn = ++turnRef.current;
    const superseded = () => turnRef.current !== turn;
    answeredRef.current = new Set();
    setLoading(true);
    try {
      // Isolated from the mapping load below on purpose. The income-account
      // list only populates the selector; the mapping list is the screen's
      // whole purpose. Sharing one try/catch meant a QuickBooks Account-query
      // failure aborted the load before the mappings request was even issued,
      // leaving an empty workbench and a toast about income accounts. runAction
      // has already toasted by the time this catch runs, so it deliberately
      // swallows and continues — except a 401, which must still reach the
      // auth redirect via the outer handler.
      if (entityType === "catalog_item" && incomeAccountHome === "workbench" && incomeAccounts === null) {
        try {
          const accountsRes = await runAction<{ data: RemoteIncomeAccount[] }>({
            request: () => fetchWithAuth(accountingPath(provider, "/income-accounts")),
            errorFallback: t("accountingMapping.failedToLoadIncomeAccounts", { provider: providerName }),
            suppressErrorToast: superseded,
            onUnauthorized,
          });
          setIncomeAccounts(accountsRes.data);
        } catch (err) {
          if (err instanceof ActionError && err.status === 401) throw err;
          if (!(err instanceof ActionError) && !superseded()) {
            handleActionError(err, t("accountingMapping.failedToLoadIncomeAccounts", { provider: providerName }));
          }
        }
        if (superseded()) return;
      }
      const mappingsRes = await runAction<{ data: MappingProposal[] }>({
        request: () => fetchWithAuth(accountingPath(provider, `/mappings?entityType=${entityType}`)),
        errorFallback: t("accountingMapping.failedToLoadMappings", { provider: providerName }),
        // The list says it, with the way to read again.
        suppressErrorToast: () => true,
        onUnauthorized,
      });
      if (superseded()) return;
      setLoadError(null);
      const answered = answeredRef.current;
      setProposals((prev) => mappingsRes.data.map((p) =>
        (answered.has(p.breezeEntityId) && prev?.find((row) => row.breezeEntityId === p.breezeEntityId)) || p));
      setRowError((prev) => {
        const next = { ...prev };
        for (const p of mappingsRes.data) if (!answered.has(p.breezeEntityId)) next[p.breezeEntityId] = p.lastError;
        return next;
      });
    } catch (err) {
      if (!superseded()) setLoadError(loadErrorFromThrown(err));
    } finally {
      if (!superseded()) setLoading(false);
    }
  }

  /**
   * Folds a curated mapping returned by the PUT/POST endpoints back into the
   * row it belongs to. The remote id, the confidence label and the row's own
   * pending selection all move together: the sync response is the only place
   * the newly created/linked QuickBooks id ever appears, so a row that ignored
   * it kept telling the operator "No match" and showed "—" in the combobox
   * until the whole list was reloaded (paper cut #2).
   */
  function applyMapping(mapping: CuratedMapping) {
    answeredRef.current.add(mapping.breezeEntityId);
    setProposals((prev) =>
      prev
        ? prev.map((p) =>
            p.breezeEntityId === mapping.breezeEntityId
              ? {
                  ...p,
                  linkStatus: mapping.linkStatus,
                  syncStatus: mapping.syncStatus,
                  proposedRemoteId: mapping.remoteEntityId,
                  // The PUT/sync response now carries the server's own
                  // `proposedRemoteName`/`confidence` (computed by
                  // `mappingResult`/`confidenceForMapping` in
                  // accountingMappingService.ts), which is authoritative —
                  // prefer it whenever present. The heuristics below only
                  // cover the case where a response omits them (defensive;
                  // also what older/partial mocks in this file's tests still
                  // exercise). Keep the one we already have when the id is
                  // unchanged. A row that had NO remote id before
                  // (p.proposedRemoteId was null) and now gets one is a fresh
                  // create — the record was just created under the Breeze
                  // display name (buildCustomerPayload / item payload), so
                  // that name IS the new record's name. Checking "no prior
                  // id" rather than p.linkStatus === "create_new" matters: a
                  // create_new row that already has an id (from an earlier
                  // create) can still be re-pointed at a *different*,
                  // already-existing remote record via manual search+confirm
                  // — that id change must NOT be relabeled with the Breeze
                  // name, since it names someone else's record. Otherwise
                  // drop the name so the picker labels the option with the id
                  // rather than another record's name.
                  proposedRemoteName:
                    mapping.proposedRemoteName != null
                      ? mapping.proposedRemoteName
                      : mapping.remoteEntityId && mapping.remoteEntityId === p.proposedRemoteId
                        ? p.proposedRemoteName
                        : mapping.remoteEntityId && !p.proposedRemoteId
                          ? p.breezeDisplayName
                          : null,
                  // A persisted remote id IS a link, not a guess — the same
                  // rule the API applies in confidenceForMapping().
                  confidence: mapping.confidence ?? (mapping.remoteEntityId ? "existing_link" : "none"),
                  lastError: mapping.lastError,
                }
              : p,
          )
        : prev,
    );
    // Drop the row's local pick so the select falls through to the server's
    // stored remote id (they agree after a successful decision, and after a
    // create/unlink the server's value is the truthful one).
    setRemoteSelection((prev) => {
      if (!(mapping.breezeEntityId in prev)) return prev;
      const next = { ...prev };
      delete next[mapping.breezeEntityId];
      return next;
    });
    setRowError((prev) => ({ ...prev, [mapping.breezeEntityId]: mapping.lastError }));
  }

  /**
   * Single handler for a rejected sync, shared by the manual button and the
   * post-decision auto-sync.
   *
   * It deliberately does NOT touch `syncStatus`. The API only persists
   * `syncStatus='error'` once a QuickBooks call actually failed; its pre-flight
   * refusals (currency_mismatch, income_account_required, item_price_required,
   * mapping_not_ready) leave the row `pending`. Painting a local "Sync failed"
   * badge over those made the row disagree with the server and silently flip
   * back to "Not synced" on the next load, with nothing left explaining why.
   * The reason is surfaced on the row instead (plus runAction's toast), and the
   * badge only reads "Sync failed" when a mapping really carries that status.
   */
  function handleSyncFailure(id: string, err: unknown) {
    if (err instanceof ActionError && err.status !== 401) {
      setRowError((prev) => ({ ...prev, [id]: err.message }));
      // Only a genuinely useful remoteName offers the "link it" flow — a
      // duplicate_name on the UPDATE path carries no `details` (its message
      // already tells the operator to rename), so there is nothing to seed.
      const remoteName = (err.body as { details?: { remoteName?: unknown } } | undefined)?.details?.remoteName;
      if (err.code === "duplicate_name" && typeof remoteName === "string" && remoteName) {
        const seed = seedSearchTerm(remoteName);
        setSearchSeed((prev) => ({ ...prev, [id]: seed }));
        remote.search(id, entityType, seed, true);
      }
    } else {
      handleActionError(err, t("accountingMapping.failedToSyncEntity", { provider: providerName }));
    }
  }

  /** The sync request itself, without row-busy/error bookkeeping, so the
   *  auto-sync that follows a decision reuses exactly the "Sync now" call. */
  async function requestSync(p: MappingProposal, opts: { joinInFlight?: boolean } = {}) {
    const res = await runAction<{ data: CuratedMapping }>({
      request: () =>
        fetchWithAuth(accountingPath(provider, "/mappings/sync"), {
          method: "POST",
          body: JSON.stringify({
            breezeEntityType: p.breezeEntityType,
            breezeEntityId: p.breezeEntityId,
          }),
        }),
      errorFallback: t("accountingMapping.failedToSyncEntity", { provider: providerName }),
      successMessage: t("accountingMapping.entitySynced", { provider: providerName }),
      // #7386: the PUT enqueues its own worker sync, so right after a decision
      // a sync_in_progress 409 means "already running", not "failed".
      ...(opts.joinInFlight
        ? { suppressErrorToast: (_status: number, code: string | undefined) => code === "sync_in_progress" }
        : {}),
      onUnauthorized,
    });
    applyMapping(res.data);
  }

  /**
   * The worker (enqueued by the PUT) holds the row's sync lock. Poll the row
   * until it leaves `pending` so it flips to Synced (or shows the worker's
   * error) without a manual reload. Bounded: a row still pending afterwards
   * stays pending and "Sync now" remains the retry.
   */
  async function settleRowAfterInFlightSync(p: MappingProposal) {
    supersedeSettlePolls(p.breezeEntityId);
    const epoch = settleEpochRef.current[p.breezeEntityId];
    const superseded = () => !mountedRef.current || settleEpochRef.current[p.breezeEntityId] !== epoch;
    for (let attempt = 0; attempt < SETTLE_POLL_ATTEMPTS; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_INTERVAL_MS));
      if (superseded()) return;
      let res: { data: MappingProposal[] };
      try {
        res = await runAction<{ data: MappingProposal[] }>({
          request: () => fetchWithAuth(accountingPath(provider, `/mappings?entityType=${p.breezeEntityType}`)),
          errorFallback: t("accountingMapping.failedToLoadMappings", { provider: providerName }),
          // A transient poll failure must not paint an error on a row whose
          // sync is fine; the row stays as saved and the next poll retries.
          suppressErrorToast: () => true,
          onUnauthorized,
        });
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) throw err;
        continue;
      }
      if (superseded()) return;
      const fresh =res.data.find((row) => row.breezeEntityId === p.breezeEntityId);
      if (!fresh || fresh.syncStatus === "pending") continue;
      answeredRef.current.add(fresh.breezeEntityId);
      setProposals((prev) => prev?.map((row) => (row.breezeEntityId === fresh.breezeEntityId ? { ...row, ...fresh } : row)) ?? prev);
      setRowError((prev) => ({
        ...prev,
        [fresh.breezeEntityId]:
          fresh.lastError ??
          (fresh.syncStatus === "error" ? t("accountingMapping.failedToSyncEntity", { provider: providerName }) : null),
      }));
      if (fresh.syncStatus !== "error") {
        showToast({ message: t("accountingMapping.entitySynced", { provider: providerName }), type: "success" });
      }
      return;
    }
    // Still pending after the poll window: don't leave the click without an
    // outcome. The row is saved; the worker (or "Sync now") finishes it.
    if (superseded()) return;
    showToast({ message: t("accountingMapping.mappingSaved", { provider: providerName }), type: "success" });
  }

  async function decide(p: MappingProposal, decision: MappingDecision, remoteEntityId?: string) {
    const id = p.breezeEntityId;
    supersedeSettlePolls(id);
    remote.keepChoice(id);
    setRowBusy((prev) => ({ ...prev, [id]: true }));
    setRowError((prev) => ({ ...prev, [id]: null }));
    setSearchSeed((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    // The PUT only RECORDS the decision — nothing reaches QuickBooks until a
    // sync runs. Operators read the saved row as "done" and left ~10 confirmed
    // customers unsynced on prod (paper cut #1), so push it straight away and
    // keep "Sync now" as the manual retry. An unlink has nothing to push.
    const autoSyncs = decision !== "unlinked";
    try {
      const res = await runAction<{ data: CuratedMapping }>({
        request: () =>
          fetchWithAuth(accountingPath(provider, "/mappings"), {
            method: "PUT",
            body: JSON.stringify({
              breezeEntityType: p.breezeEntityType,
              breezeEntityId: id,
              decision,
              ...(remoteEntityId ? { remoteEntityId } : {}),
            }),
          }),
        errorFallback: t("accountingMapping.failedToSaveMapping", { provider: providerName }),
        // One click, one outcome. When the push follows, the sync's own toast
        // is the result the operator cares about; a "Mapping saved" toast in
        // front of it just doubles the noise.
        ...(autoSyncs ? {} : { successMessage: t("accountingMapping.mappingSaved", { provider: providerName }) }),
        onUnauthorized,
      });
      applyMapping(res.data);
      if (autoSyncs) {
        // The saved row, not the button that produced it, decides whether the
        // push is allowed — the same gate "Sync now" applies.
        if (syncGatedForMapping(res.data)) {
          showToast({ message: t("accountingMapping.mappingSaved", { provider: providerName }), type: "success" });
        } else {
          try {
            await requestSync(p, { joinInFlight: true });
          } catch (err) {
            if (err instanceof ActionError && err.code === "sync_in_progress") {
              try {
                await settleRowAfterInFlightSync(p);
              } catch (pollErr) {
                handleSyncFailure(id, pollErr);
              }
            } else {
              handleSyncFailure(id, err);
            }
          }
        }
      }
    } catch (err) {
      if (err instanceof ActionError && err.status !== 401) {
        setRowError((prev) => ({ ...prev, [id]: err.message }));
      } else {
        handleActionError(err, t("accountingMapping.failedToSaveMapping", { provider: providerName }));
      }
    } finally {
      setRowBusy((prev) => ({ ...prev, [id]: false }));
    }
  }

  async function sync(p: MappingProposal) {
    const id = p.breezeEntityId;
    supersedeSettlePolls(id);
    remote.keepChoice(id);
    setRowBusy((prev) => ({ ...prev, [id]: true }));
    setRowError((prev) => ({ ...prev, [id]: null }));
    setSearchSeed((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      await requestSync(p);
    } catch (err) {
      handleSyncFailure(id, err);
    } finally {
      setRowBusy((prev) => ({ ...prev, [id]: false }));
    }
  }

  async function saveIncomeAccount() {
    setSavingIncomeAccount(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(accountingPath(provider, "/settings"), {
            method: "PATCH",
            body: JSON.stringify({ defaultIncomeAccountRef: incomeAccountRef || null }),
          }),
        errorFallback: t("accountingMapping.failedToSaveIncomeAccount", { provider: providerName }),
        successMessage: t("accountingMapping.incomeAccountSaved", { provider: providerName }),
        onUnauthorized,
      });
      const saved = incomeAccountRef || null;
      setSavedIncomeAccountRef(saved);
      onSettingsChanged?.({ defaultIncomeAccountRef: saved });
    } catch (err) {
      handleActionError(err, t("accountingMapping.failedToSaveIncomeAccount", { provider: providerName }));
    } finally {
      setSavingIncomeAccount(false);
    }
  }

  // Only a CREATE against QuickBooks requires a default income account (the
  // API's income_account_required guard is `isCreate && !defaultIncomeAccountRef`,
  // where isCreate means the mapping has no remoteEntityId yet — see
  // syncMappedEntity in accountingMappingService.ts). The "Create new" button
  // always issues a create decision, so it's gated for every item row.
  // "Sync now" on an already-confirmed/linked row pushes an UPDATE, which
  // never touches the income account, so only a `create_new` row's sync
  // (which may still be an unpersisted create) is gated.
  const createGated = entityType === "catalog_item" && !savedIncomeAccountRef;
  /** The gate of the auto-sync, read from the PUT response; the list applies the same one to "Sync now". */
  function syncGatedForLinkStatus(linkStatus: MappingLinkStatus): boolean {
    return entityType === "catalog_item" && linkStatus === "create_new" && !savedIncomeAccountRef;
  }
  function syncGatedForMapping(mapping: CuratedMapping): boolean {
    return syncGatedForLinkStatus(mapping.linkStatus);
  }

  const tabTestId = `${provider}-mapping-tab-`;
  const stripTab = tab === itemsTab ? "items" : "customers";

  return (
    <div data-testid={`${provider}-mapping-workbench`} className="space-y-4 rounded-lg border bg-card p-5">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">{t("accountingMapping.mappingTitle", { provider: providerName })}</h2>
        <button
          type="button"
          data-testid={`${provider}-mapping-load`}
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
        >
          {loading && <Loader2 className="h-4 w-4 animate-spin" />}
          {proposals ? t("accountingMapping.refreshMappings", { provider: providerName }) : t("accountingMapping.loadMappings", { provider: providerName })}
        </button>
      </div>

      <OverflowTabs
        tabs={[
          { id: "customers", label: t("accountingMapping.customers", { provider: providerName }), icon: null },
          { id: "items", label: t("accountingMapping.items", { provider: providerName }), icon: null },
        ]}
        activeTab={stripTab}
        onTabChange={(id) => switchTab(id === "items" ? itemsTab : customersTab)}
        testIdPrefix={tabTestId}
        mobileMode="scroll"
        ariaLabel={t("accountingMapping.mappingTitle", { provider: providerName })}
      />

      <div
        role="tabpanel"
        id={overflowPanelId(stripTab, tabTestId)}
        aria-labelledby={overflowTabId(stripTab, tabTestId)}
        className="space-y-4"
      >

      {entityType === "catalog_item" && incomeAccountHome === "workbench" && (
        <div className="rounded-md border bg-muted/30 p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={`${provider}-income-account-select`} className="font-medium">
              {t("accountingMapping.incomeAccount", { provider: providerName })}
            </label>
            <select
              id={`${provider}-income-account-select`}
              data-testid={`${provider}-income-account-select`}
              value={incomeAccountRef}
              onChange={(e) => setIncomeAccountRef(e.target.value)}
              className="max-w-full rounded-md border px-2 py-1"
            >
              <option value="">—</option>
              {/* Transient-orphan guard: the saved/selected ref can be set
                  before `incomeAccounts` has loaded (e.g. on mount from
                  `defaultIncomeAccountRef`), which would otherwise leave the
                  controlled `value` pointing at an <option> that doesn't
                  exist yet. Render a placeholder carrying that id until the
                  real list loads and (usually) supersedes it. */}
              {incomeAccountRef && !(incomeAccounts ?? []).some((a) => a.id === incomeAccountRef) && (
                <option value={incomeAccountRef}>{incomeAccountRef}</option>
              )}
              {(incomeAccounts ?? []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.displayName}
                </option>
              ))}
            </select>
            <button
              type="button"
              data-testid={`${provider}-income-account-save`}
              onClick={() => void saveIncomeAccount()}
              disabled={savingIncomeAccount || !incomeAccountRef || !canManageAccounting}
              className="inline-flex h-8 items-center rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              {t("accountingMapping.saveIncomeAccount", { provider: providerName })}
            </button>
          </div>
          {!savedIncomeAccountRef && (
            <p
              data-testid={`${provider}-income-account-required`}
              className="mt-2 text-warning-ink"
            >
              {t("accountingMapping.incomeAccountRequired", { provider: providerName })}
            </p>
          )}
        </div>
      )}

      {entityType === "catalog_item" && incomeAccountHome === "settings" && !savedIncomeAccountRef && (
        <p
          data-testid={`${provider}-income-account-in-settings`}
          className="rounded-md border bg-muted/30 p-3 text-sm"
        >
          {t("accountingMapping.incomeAccountInSettings", { provider: providerName })}
        </p>
      )}

      <StateRegion label={t("accountingMapping.mappingTitle")} className="space-y-4">
      {loadError && proposals && (
        <ReadFailed
          variant="warning"
          message={[t("common:stateParts.error.refreshFailed"), loadError.message].filter(Boolean).join(" ")}
          retrying={loading}
          onRetry={load}
          testId={`${provider}-mapping-refresh-failed`}
        />
      )}
      {(proposals || loading || loadError) && (
        <AccountingMappingList
          key={tab}
          provider={provider}
          entityType={entityType}
          proposals={proposals ?? NO_PROPOSALS}
          loading={loading}
          error={proposals ? null : loadError}
          onRetry={() => void load()}
          canWrite={canWriteMapping}
          remoteIdFor={remoteIdFor}
          onSelectRemote={(id, remoteId) => { remote.keepChoice(id); selectRemote(id, remoteId); }}
          searchOf={remote.searchOf}
          onSearchRemote={(id, term) => remote.search(id, entityType, term)}
          busy={rowBusy}
          errors={rowError}
          duplicates={searchSeed}
          createBlocked={createGated ? t("accountingMapping.incomeAccountRequired", { provider: providerName }) : null}
          onConfirm={(p, remoteId) => decide(p, "confirmed", remoteId)}
          onCreate={(p) => decide(p, "create_new")}
          onUnlink={(p) => decide(p, "unlinked")}
          onSync={sync}
        />
      )}
      </StateRegion>
      </div>
    </div>
  );
}
