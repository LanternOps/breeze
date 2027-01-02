import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Boxes,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Plug,
  RefreshCw,
  Save,
  Unplug,
} from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { fetchAllOrganizationsFrom } from "../../lib/fetchAllOrganizations";
import { HttpError } from "../../lib/httpError";
import { runAction, handleActionError, mayHaveHappened, ActionError } from "../../lib/runAction";
import { CHIP_TONE } from "../shared/chipTones";
import { showToast } from "../shared/Toast";
import ReadFailed from "../shared/ReadFailed";
import { LoadErrorState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from "../shared/states";
import { navigateTo } from "@/lib/navigation";
import { replaceUrl } from "@/lib/replaceUrl";
import { loginPathWithNext, useJwtClaims } from "../../lib/authScope";
import { formatDateTime } from "@/lib/dateTimeFormat";
import LinkSubscriptionPicker from "./LinkSubscriptionPicker";
import { Pax8CompanyList, type OrgOption, type Pax8Company } from "./Pax8CompanyList";
import { Pax8SubscriptionList, type Pax8Subscription } from "./Pax8SubscriptionList";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { IntegrationPanelHeader } from "./IntegrationPanelHeader";
import { SuggestedMatchReviewModal } from "./matching/SuggestedMatchReviewModal";
import {
  buildReviewLists,
  type Pax8MappingSummary,
} from "./matching/pax8Suggestions";
import { waitForSyncCompletion } from "./pax8SyncPoll";
import { useUnsavedForm } from "../settings/unsavedForms";
import {
  Pax8DisconnectButton,
  Pax8DisconnectedNotice,
  type Pax8Kept,
  type Pax8KeptSoFar,
} from "./Pax8Disconnect";

// ── Types mirrored from apps/api/src/routes/pax8.ts ────────────────────────
interface Pax8Integration {
  id: string;
  partnerId: string;
  name: string;
  apiBaseUrl: string;
  tokenUrl: string;
  isActive: boolean;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastSyncError: string | null;
  createdAt?: string;
  updatedAt?: string;
  hasClientId: boolean;
  hasClientSecret: boolean;
  hasWebhookSecret: boolean;
}

const UNAUTHORIZED = () =>
  void navigateTo(loginPathWithNext(), { replace: true });
/** Pax8 writes are MFA-gated server-side; a 403 "MFA required" should read as a
 *  setup hint, not a raw permission error. */
function isMfaError(err: unknown): boolean {
  return (
    err instanceof ActionError &&
    err.status === 403 &&
    /mfa required/i.test(err.message)
  );
}

/** Takes the search, order and page of both lists out of the address. */
function forgetListViews(): void {
  const [key, ...params] = window.location.hash.replace(/^#/, "").split("&");
  const kept = params.filter((param) => !/^(companies|subscriptions)\./.test(param));
  if (kept.length !== params.length) {
    replaceUrl(`${window.location.pathname}${window.location.search}#${[key, ...kept].join("&")}`);
  }
}

export default function Pax8Integration() {
  const { t } = useTranslation("integrations");
  const [loading, setLoading] = useState(true);
  // False until the connection was read: then nothing says whether there is one.
  const [read, setRead] = useState(false);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [mfaNeeded, setMfaNeeded] = useState(false);
  const [orgOptionsFailed, setOrgOptionsFailed] = useState(false);
  const [integration, setIntegration] = useState<Pax8Integration | null>(null);
  // Set while Pax8 is disconnected but was connected before.
  const [kept, setKept] = useState<Pax8KeptSoFar | null>(null);
  // Counts what this page did to the connection: a read from before is dropped.
  const connectionRef = useRef(0);

  // Config form
  const [name, setName] = useState("Pax8");
  // The name that the form was filled with or last saved as: only a difference from it is unsaved text.
  const [keptName, setKeptName] = useState("Pax8");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  useUnsavedForm(name !== keptName || [clientId, clientSecret, webhookSecret].some((typed) => typed !== ""));
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  // Companies + subscriptions
  const [companies, setCompanies] = useState<Pax8Company[]>([]);
  const [companiesRead, setCompaniesRead] = useState(false);
  const [companiesError, setCompaniesError] = useState<LoadError | null>(null);
  const [companiesLoading, setCompaniesLoading] = useState(false);
  // The newest read of the companies: an older answer is dropped.
  const companiesSeq = useRef(0);
  // A change makes the list of subscriptions read its page again.
  const [subscriptionsToken, setSubscriptionsToken] = useState(0);
  const [orgOptions, setOrgOptions] = useState<OrgOption[]>([]);
  const [mappingCompanyIds, setMappingCompanyIds] = useState<ReadonlySet<string>>(new Set());
  const [linkingSub, setLinkingSub] = useState<Pax8Subscription | null>(null);
  const [summary, setSummary] = useState<Pax8MappingSummary | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [staleNotice, setStaleNotice] = useState(false);
  const [newSinceSync, setNewSinceSync] = useState(0);
  const syncAbortRef = useRef<AbortController | null>(null);

  // Cancel any in-flight sync poll on unmount.
  useEffect(() => () => syncAbortRef.current?.abort(), []);

  const jwt = useJwtClaims();
  const isOrgScoped = jwt.status === "resolved" && jwt.claims.scope === "organization";

  const isConfigured = !!integration;
  // A fresh integration needs both credentials; an existing one may save with
  // either field blank to keep the stored secret (the API keeps existing if omitted).
  // The test uses the stored credentials, so its answer would not be about these.
  const credentialsTyped = clientId.trim() !== "" || clientSecret.trim() !== "";
  const canSave =
    name.trim().length > 0 &&
    (isConfigured ||
      (clientId.trim().length > 0 && clientSecret.trim().length > 0));

  // `fill` writes the stored name into the form; every later read leaves what was typed.
  const fetchIntegration = useCallback(async (fill = false) => {
    const connection = connectionRef.current;
    const res = await fetchWithAuth("/pax8/integration");
    if (res.status === 401) {
      UNAUTHORIZED();
      return null;
    }
    const json = await res.json().catch(() => ({}));
    // Saved or disconnected meanwhile: what this read says, or that it failed, is past.
    if (connection !== connectionRef.current) return null;
    if (!res.ok) {
      throw Object.assign(new HttpError(res.status, res.statusText), { body: json });
    }
    const { data, disconnected } = json as { data: Pax8Integration | null; disconnected?: Pax8Kept };
    setRead(true);
    setLoadError(null);
    setIntegration(data);
    setKept(data ? null : (disconnected ?? null));
    if (data) {
      if (fill) {
        setName(data.name);
        setKeptName(data.name);
      }
    }
    // The form goes on with the name from before, unless another was typed.
    else if (disconnected) {
      const nameFromBefore = (current: string) => (current === "Pax8" ? disconnected.name : current);
      setName(nameFromBefore);
      setKeptName(nameFromBefore);
    }
    return data;
  }, []);

  const reloadSubscriptions = useCallback(() => setSubscriptionsToken((token) => token + 1), []);

  /** Null: the companies could not be read. */
  const fetchCompanies = useCallback(async (): Promise<Pax8Company[] | null> => {
    const connection = connectionRef.current;
    const seq = ++companiesSeq.current;
    let loaded: Pax8Company[] | null = null;
    let loadedSummary: Pax8MappingSummary | null = null;
    let error: LoadError | null = null;
    setCompaniesLoading(true);
    try {
      const res = await fetchWithAuth("/pax8/companies");
      const body = (await res.json().catch(() => null)) as { data?: Pax8Company[]; summary?: Pax8MappingSummary } | null;
      if (res.ok && body) {
        loaded = body.data ?? [];
        loadedSummary = body.summary ?? null;
      } else {
        error = loadErrorFromStatus(res.ok ? 500 : res.status, body);
      }
    } catch (err) {
      error = loadErrorFromThrown(err);
    }
    if (connection !== connectionRef.current) return null;
    if (seq !== companiesSeq.current) return loaded;
    setCompaniesLoading(false);
    setCompaniesRead(loaded !== null);
    setCompaniesError(error);
    if (loaded) {
      setCompanies(loaded);
      setSummary(loadedSummary);
    }
    return loaded;
  }, []);

  const orgOptionsSeq = useRef(0);
  const fetchOrgOptions = useCallback(async () => {
    const mine = ++orgOptionsSeq.current;
    try {
      const orgs = await fetchAllOrganizationsFrom<OrgOption>("/orgs/organizations");
      if (mine !== orgOptionsSeq.current) return;
      setOrgOptions(orgs);
      setOrgOptionsFailed(false);
    } catch (err) {
      console.error("[pax8] organizations fetch failed:", err);
      if (mine === orgOptionsSeq.current) setOrgOptionsFailed(true);
    }
  }, []);

  const fetchCompaniesAndSubs = useCallback(async () => {
    const connection = connectionRef.current;
    reloadSubscriptions();
    const loadedCompanies = await fetchCompanies();
    if (connection !== connectionRef.current) return loadedCompanies;
    await fetchOrgOptions();
    return loadedCompanies;
  }, [fetchCompanies, fetchOrgOptions, reloadSubscriptions]);

  /**
   * Re-read companies after a mutation that already succeeded. A failed or
   * non-OK refresh must never surface as a failed mutation: warn instead.
   */
  const refreshAfterMutation = useCallback(async () => {
    const loaded = await fetchCompaniesAndSubs();
    if (loaded === null) {
      showToast({
        type: "warning",
        message: t("pax8Integration.companiesRefreshFailed"),
      });
    }
  }, [fetchCompaniesAndSubs]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchIntegration(true);
      if (data) await fetchCompaniesAndSubs();
    } catch (err) {
      setLoadError(loadErrorFromThrown(err));
    } finally {
      setLoading(false);
    }
  }, [fetchIntegration, fetchCompaniesAndSubs]);

  useEffect(() => {
    if (isOrgScoped) {
      setLoading(false);
      return;
    }
    void load();
  }, [load, isOrgScoped]);

  const handleSave = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    setMfaNeeded(false);
    setTestResult(null);
    try {
      // Only include secrets the user actually entered so an update keeps the
      // stored credential when the field is left blank.
      const body: Record<string, unknown> = { name: name.trim() };
      if (clientId.trim()) body.clientId = clientId.trim();
      if (clientSecret.trim()) body.clientSecret = clientSecret.trim();
      if (webhookSecret.trim()) body.webhookSecret = webhookSecret.trim();

      const result = await runAction<
        Pax8Integration & { syncWarning?: string }
      >({
        request: () =>
          fetchWithAuth("/pax8/integration", {
            method: "POST",
            body: JSON.stringify(body),
          }),
        errorFallback: t("pax8Integration.failedToSaveThePax8Integration"),
        successMessage: isConfigured
          ? t("pax8Integration.integrationUpdated")
          : t("pax8Integration.integrationConnected"),
        onUnauthorized: UNAUTHORIZED,
      });
      connectionRef.current += 1;
      setLoadError(null);
      setIntegration(result);
      setKept(null);
      setName(result.name);
      setKeptName(result.name);
      setClientId("");
      setClientSecret("");
      setShowSecret(false);
      setWebhookSecret("");
      await fetchCompaniesAndSubs();
    } catch (err) {
      setMfaNeeded(isMfaError(err));
      handleActionError(
        err,
        t("pax8Integration.failedToSaveThePax8Integration"),
      );
    } finally {
      setSaving(false);
    }
  }, [
    saving,
    name,
    clientId,
    clientSecret,
    webhookSecret,
    isConfigured,
    fetchCompaniesAndSubs,
  ]);

  const handleTest = useCallback(async () => {
    if (testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      await runAction({
        request: () =>
          fetchWithAuth("/pax8/integration/test", {
            method: "POST",
            body: JSON.stringify({}),
          }),
        errorFallback: t("pax8Integration.pax8ConnectionTestFailed"),
        successMessage: t("pax8Integration.pax8ConnectionTestSucceeded"),
        onUnauthorized: UNAUTHORIZED,
      });
      setTestResult({
        ok: true,
        message: t("pax8Integration.connectionTestSucceeded"),
      });
    } catch (err) {
      const message = isMfaError(err)
        ? t("pax8Integration.mfaRequiredHint")
        : err instanceof ActionError
          ? err.message
          : t("pax8Integration.pax8ConnectionTestFailed");
      setTestResult({ ok: false, message });
      handleActionError(err, t("pax8Integration.pax8ConnectionTestFailed"));
    } finally {
      setTesting(false);
    }
  }, [testing]);

  const handleSync = useCallback(async () => {
    if (syncAbortRef.current) return; // a sync poll is already running
    const controller = new AbortController();
    syncAbortRef.current = controller;
    setSyncing(true);
    setMfaNeeded(false);
    setNewSinceSync(0);
    // Snapshot first: the worker can finish before the enqueue response lands.
    const before = {
      lastSyncAt: integration?.lastSyncAt ?? null,
      updatedAt: integration?.updatedAt ?? null,
    };
    const knownIds = new Set(companies.map((c) => c.pax8CompanyId));
    try {
      await runAction({
        request: () =>
          fetchWithAuth("/pax8/sync", {
            method: "POST",
            body: JSON.stringify({}),
          }),
        errorFallback: t("pax8Integration.failedToScheduleAPax8Sync"),
        successMessage: t("pax8Integration.pax8SyncScheduled"),
        onUnauthorized: UNAUTHORIZED,
      });
      // The sync runs in a worker; wait for lastSyncAt to move before re-reading.
      const finished = await waitForSyncCompletion({
        before,
        signal: controller.signal,
        read: async () => {
          const res = await fetchWithAuth("/pax8/integration");
          if (!res.ok) return null;
          const json = (await res.json().catch(() => ({}))) as {
            data?: Pax8Integration | null;
          };
          return json.data ?? null;
        },
      });
      if (controller.signal.aborted) return;
      if (!finished) {
        showToast({
          type: "warning",
          message: t("pax8Integration.syncStillRunning"),
        });
      }
      // The sync is over whatever this read says; a failure is said above the card.
      await fetchIntegration().catch((err) => setLoadError(loadErrorFromThrown(err)));
      const loaded = await fetchCompaniesAndSubs();
      if (controller.signal.aborted) return;
      if (finished && loaded) {
        setNewSinceSync(
          loaded.filter((c) => !knownIds.has(c.pax8CompanyId)).length,
        );
      }
    } catch (err) {
      setMfaNeeded(isMfaError(err));
      handleActionError(err, t("pax8Integration.failedToScheduleAPax8Sync"));
    } finally {
      if (syncAbortRef.current === controller) syncAbortRef.current = null;
      if (!controller.signal.aborted) setSyncing(false);
    }
  }, [integration, companies, fetchIntegration, fetchCompaniesAndSubs]);

  const mappedCustomers = useMemo(
    () => (companiesRead
      ? new Set(companies.flatMap((c) => (c.mappedOrgId && !c.ignored ? [c.mappedOrgId] : []))).size
      : null),
    [companies, companiesRead],
  );

  /** Back to the form to connect. What was typed stays; what belongs to the connection goes. */
  const handleDisconnected = useCallback(() => {
    connectionRef.current += 1;
    syncAbortRef.current?.abort();
    syncAbortRef.current = null;
    setSyncing(false);
    setNewSinceSync(0);
    setTestResult(null);
    setLoadError(null);
    setMfaNeeded(false);
    setReviewOpen(false);
    setLinkingSub(null);
    setIntegration(null);
    setCompanies([]);
    setCompaniesRead(false);
    setSummary(null);
    setCompaniesError(null);
    setCompaniesLoading(false);
    forgetListViews();
    setKept({ mappedOrganizations: mappedCustomers, linkedSubscriptions: null });
    // The server's own numbers; without them the note stays as it is.
    fetchIntegration().catch((err) => console.warn("[pax8] could not read what was kept:", err));
  }, [mappedCustomers, fetchIntegration]);

  /** The answer to a disconnect got lost: shows it if it happened, else leaves the page alone. */
  const checkDisconnected = useCallback(async () => {
    try {
      const res = await fetchWithAuth("/pax8/integration");
      if (!res.ok) return;
      const json = (await res.json()) as { data?: Pax8Integration | null };
      if (json.data === null) handleDisconnected();
    } catch {
      // Still no answer. The failed disconnect was already reported.
    }
  }, [handleDisconnected]);

  const mapCompany = useCallback(
    async (
      company: Pax8Company,
      orgId: string | null,
      source?: "manual" | "suggestion",
    ): Promise<boolean> => {
      if (!integration) return false;
      const savingEnds = () => setMappingCompanyIds((ids) => new Set([...ids].filter((id) => id !== company.pax8CompanyId)));
      setMappingCompanyIds((ids) => new Set([...ids, company.pax8CompanyId]));
      try {
        await runAction({
          request: () =>
            fetchWithAuth("/pax8/companies/map", {
              method: "POST",
              body: JSON.stringify({
                integrationId: integration.id,
                pax8CompanyId: company.pax8CompanyId,
                orgId,
                ...(source ? { source } : {}),
              }),
            }),
          errorFallback: t("pax8Integration.failedToMapThePax8Company"),
          successMessage: orgId
            ? t("pax8Integration.companyMapped")
            : t("pax8Integration.companyUnmapped"),
          onUnauthorized: UNAUTHORIZED,
        });
      } catch (err) {
        handleActionError(err, t("pax8Integration.failedToMapThePax8Company"));
        // No clear answer: the list says whether it was changed.
        if (mayHaveHappened(err)) await fetchCompanies();
        savingEnds();
        return false;
      }
      // Re-read: the server decides the row's final shape (mappedOrgId,
      // suggestion, summary), so never merge the POST response locally.
      try {
        await refreshAfterMutation();
      } finally {
        savingEnds();
      }
      return true;
    },
    [integration, refreshAfterMutation, fetchCompanies],
  );

  const { items: reviewItems, blocked: reviewBlocked } = useMemo(
    () => buildReviewLists(companies),
    [companies],
  );

  const confirmBulk = useCallback(
    async (keys: string[]) => {
      if (!integration) return;
      const orgByCompany = new Map(
        reviewItems.map((i) => {
          const s = companies.find((c) => c.pax8CompanyId === i.key)?.suggestion;
          return [i.key, s && s.status === "match" ? s.orgId : null] as const;
        }),
      );
      const items = keys.flatMap((key) => {
        const orgId = orgByCompany.get(key);
        return orgId
          ? [{ pax8CompanyId: key, orgId, expectedOrgId: null }]
          : [];
      });
      setStaleNotice(false);
      try {
        await runAction({
          request: () =>
            fetchWithAuth("/pax8/companies/map-bulk", {
              method: "POST",
              body: JSON.stringify({ integrationId: integration.id, items }),
            }),
          errorFallback: t("pax8Integration.failedToMapThePax8Company"),
          successMessage: t("externalMatch.bulkMapped", { count: items.length }),
          onUnauthorized: UNAUTHORIZED,
          // The stale-review outcome gets its own notice; avoid a second toast.
          suppressErrorToast: (status, code) =>
            status === 409 && code === "STALE_REVIEW",
        });
        setReviewOpen(false);
      } catch (err) {
        if (
          err instanceof ActionError &&
          err.status === 409 &&
          err.code === "STALE_REVIEW"
        ) {
          setStaleNotice(true);
          showToast({ type: "warning", message: t("externalMatch.staleReview") });
          // Reload and keep the modal open on the fresh rows.
          await refreshAfterMutation();
          return;
        }
        handleActionError(err, t("pax8Integration.failedToMapThePax8Company"));
        return;
      }
      await refreshAfterMutation();
    },
    [integration, companies, reviewItems, refreshAfterMutation],
  );

  const unlinkSubscription = useCallback(
    async (sub: Pax8Subscription) => {
      if (!integration) return;
      try {
        await runAction({
          request: () =>
            fetchWithAuth("/pax8/subscriptions/link", {
              method: "DELETE",
              body: JSON.stringify({
                integrationId: integration.id,
                subscriptionSnapshotId: sub.id,
              }),
            }),
          errorFallback: t("pax8Integration.couldNotUnlinkTheSubscription"),
          successMessage: t("pax8Integration.subscriptionUnlinked"),
          onUnauthorized: UNAUTHORIZED,
        });
        reloadSubscriptions();
      } catch (err) {
        if (isMfaError(err)) {
          showToast({
            type: "error",
            message: t("pax8Integration.mfaRequiredHint"),
          });
          return;
        }
        handleActionError(
          err,
          t("pax8Integration.couldNotUnlinkTheSubscription"),
        );
      }
    },
    [integration, reloadSubscriptions],
  );

  const toggleSync = useCallback(
    async (sub: Pax8Subscription) => {
      if (!integration || !sub.contractLineId) return;
      try {
        await runAction({
          request: () =>
            fetchWithAuth("/pax8/subscriptions/link", {
              method: "POST",
              body: JSON.stringify({
                integrationId: integration.id,
                subscriptionSnapshotId: sub.id,
                contractLineId: sub.contractLineId,
                syncEnabled: !sub.syncEnabled,
              }),
            }),
          errorFallback: t("pax8Integration.couldNotUpdateObservationTracking"),
          successMessage: sub.syncEnabled
            ? t("pax8Integration.observationsPaused")
            : t("pax8Integration.observationsResumed"),
          onUnauthorized: UNAUTHORIZED,
        });
        reloadSubscriptions();
      } catch (err) {
        if (isMfaError(err)) {
          showToast({
            type: "error",
            message: t("pax8Integration.mfaRequiredHint"),
          });
          return;
        }
        handleActionError(
          err,
          t("pax8Integration.couldNotUpdateObservationTracking"),
        );
      }
    },
    [integration, reloadSubscriptions],
  );

  if (isOrgScoped) {
    return (
      <div className="space-y-6" data-testid="pax8-panel">
        <IntegrationPanelHeader
          icon={<Boxes className="h-4 w-4" />}
          title={t("pax8Integration.pax8")}
        />
        <p
          className="text-center text-sm text-muted-foreground"
          data-testid="pax8-org-scope"
        >
          {t(
            "pax8Integration.thePax8DistributorIntegrationIsAvailableToPartner",
          )}
        </p>
      </div>
    );
  }

  if (!read) {
    return (
      <StateRegion label={t("pax8Integration.pax8")} className="space-y-6">
        <IntegrationPanelHeader
          icon={<Boxes className="h-4 w-4" />}
          title={t("pax8Integration.pax8")}
          description={t("pax8Integration.connectPax8ToSyncCompaniesAndLicenseSubscriptions")}
        />
        {loadError && !loading ? (
          <LoadErrorState
            error={loadError}
            title={t("pax8Integration.failedToLoadPax8Integration")}
            onRetry={() => void load()}
            testId="pax8-load-error"
          />
        ) : (
          <div
            className="flex items-center justify-center py-20"
            data-state-loading=""
            data-testid="pax8-loading"
          >
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        )}
      </StateRegion>
    );
  }

  const lastSyncFailed =
    integration?.lastSyncStatus === "error" ||
    integration?.lastSyncStatus === "failed";
  const syncStatusColor =
    integration?.lastSyncStatus === "success"
      ? "text-success-ink"
      : lastSyncFailed
        ? "text-destructive-ink"
        : "text-muted-foreground";
  const syncStatusLabel = (() => {
    const status = integration?.lastSyncStatus;
    if (!status || status === "configured") return t("pax8Integration.notYetRun");
    if (lastSyncFailed) return t("pax8Integration.syncStates.failed");
    if (status === "success") return t("pax8Integration.syncStates.success");
    if (status === "running") return t("pax8Integration.syncStates.running");
    return status;
  })();

  return (
    <StateRegion label={t("pax8Integration.pax8")}>
    <div className="space-y-6" data-testid="pax8-panel">
      {/* Header */}
      <IntegrationPanelHeader
        icon={<Boxes className="h-4 w-4" />}
        title={t("pax8Integration.pax8")}
        description={t(
          "pax8Integration.connectPax8ToSyncCompaniesAndLicenseSubscriptions",
        )}
        actions={
          isConfigured && lastSyncFailed ? (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.danger}`}
              data-testid="pax8-status-sync-failed"
            >
              <AlertTriangle className="h-3.5 w-3.5" />{" "}
              {t("pax8Integration.lastSyncFailed")}
            </span>
          ) : isConfigured ? (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.success}`}
              data-testid="pax8-status-connected"
            >
              <CheckCircle2 className="h-3.5 w-3.5" /> {t("common:states.active")}
            </span>
          ) : (
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${CHIP_TONE.neutral}`}
              data-testid="pax8-status-disconnected"
            >
              <Unplug className="h-3.5 w-3.5" /> {t("connectionCard.notConnected")}
            </span>
          )
        }
      />

      {loadError && (
        <ReadFailed
          variant="warning"
          message={t("connectionCard.refreshFailed", { name: "Pax8" })}
          onRetry={() => fetchIntegration().then(() => undefined, (err) => setLoadError(loadErrorFromThrown(err)))}
          testId="pax8-refresh-failed"
        />
      )}
      {mfaNeeded && (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive"
          data-testid="pax8-mfa-hint"
        >
          {t("pax8Integration.mfaRequiredHint")}
        </div>
      )}

      {/* Connection card */}
      <div className="rounded-xl border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">
          {t("pax8Integration.connection")}
        </h2>
        <p className="mb-4 text-sm text-muted-foreground">
          {t("pax8Integration.enterYourPax8OAuthClientCredentialsSecretsAre")}
        </p>
        {!isConfigured && kept && <Pax8DisconnectedNotice kept={kept} />}

        <div className="grid gap-4 md:grid-cols-2">
          <div className="md:col-span-2">
            <label htmlFor="pax8-name" className="mb-1 block text-sm font-medium">
              {t("pax8Integration.displayName")}
            </label>
            <input
              id="pax8-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("pax8Integration.pax8")}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm outline-hidden focus:ring-2 focus:ring-primary/30"
              data-testid="pax8-name"
            />
          </div>

          <div>
            <label htmlFor="pax8-client-id" className="mb-1 block text-sm font-medium">
              {t("pax8Integration.clientID")}
              {integration?.hasClientId && (
                <span
                  className="ml-1 inline-flex items-center gap-1 text-xs text-success-ink"
                  data-testid="pax8-has-client-id"
                >
                  <CheckCircle2 className="h-3 w-3" />{" "}
                  {t("pax8Integration.configured")}
                </span>
              )}
            </label>
            <input
              id="pax8-client-id"
              type="text"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder={
                integration?.hasClientId
                  ? t("pax8Integration.storedSecret")
                  : t("pax8Integration.clientIdPlaceholder")
              }
              className="h-10 w-full rounded-md border bg-background px-3 text-sm outline-hidden focus:ring-2 focus:ring-primary/30"
              data-testid="pax8-client-id"
            />
          </div>

          <div>
            <label htmlFor="pax8-client-secret" className="mb-1 block text-sm font-medium">
              {t("pax8Integration.clientSecret")}
              {integration?.hasClientSecret && (
                <span
                  className="ml-1 inline-flex items-center gap-1 text-xs text-success-ink"
                  data-testid="pax8-has-client-secret"
                >
                  <CheckCircle2 className="h-3 w-3" />{" "}
                  {t("pax8Integration.configured")}
                </span>
              )}
            </label>
            <div className="relative">
              <input
                id="pax8-client-secret"
                type={showSecret ? "text" : "password"}
                autoComplete="new-password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder={
                  integration?.hasClientSecret
                    ? t("pax8Integration.storedSecret")
                    : t("pax8Integration.clientSecretPlaceholder")
                }
                className="h-10 w-full rounded-md border bg-background px-3 pr-10! text-sm pointer-coarse:pr-11! outline-hidden focus:ring-2 focus:ring-primary/30"
                data-testid="pax8-client-secret"
              />
              <button
                type="button"
                onClick={() => setShowSecret(!showSecret)}
                className="absolute right-0.5 top-1/2 inline-flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:text-foreground pointer-coarse:right-0 pointer-coarse:h-11 pointer-coarse:w-11"
                aria-label={
                  showSecret
                    ? t("pax8Integration.hideSecret")
                    : t("pax8Integration.showSecret")
                }
              >
                {showSecret ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </button>
            </div>
          </div>

          <div className="md:col-span-2">
            <label htmlFor="pax8-webhook-secret" className="mb-1 block text-sm font-medium">
              {t("pax8Integration.webhookSecret")}
              <span className="text-xs text-muted-foreground">
                {t("pax8Integration.optional")}
              </span>{" "}
              {integration?.hasWebhookSecret && (
                <span
                  className="ml-1 inline-flex items-center gap-1 text-xs text-success-ink"
                  data-testid="pax8-has-webhook-secret"
                >
                  <CheckCircle2 className="h-3 w-3" />{" "}
                  {t("pax8Integration.configured")}
                </span>
              )}
            </label>
            <input
              id="pax8-webhook-secret"
              type="password"
              autoComplete="new-password"
              value={webhookSecret}
              onChange={(e) => setWebhookSecret(e.target.value)}
              placeholder={
                integration?.hasWebhookSecret
                  ? t("pax8Integration.storedSecret")
                  : t("pax8Integration.webhookSecretPlaceholder")
              }
              className="h-10 w-full rounded-md border bg-background px-3 text-sm outline-hidden focus:ring-2 focus:ring-primary/30"
              data-testid="pax8-webhook-secret"
            />
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={!canSave && !saving}
            aria-disabled={saving || undefined}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            data-testid="pax8-save"
          >
            {saving ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}
            {isConfigured
              ? t("pax8Integration.updateConnection")
              : t("pax8Integration.connectPax8")}
          </button>
          {isConfigured && (
            <>
              <button
                type="button"
                onClick={() => void handleTest()}
                disabled={!testing && credentialsTyped}
                aria-disabled={testing || undefined}
                aria-describedby={credentialsTyped ? "pax8-test-needs-save" : undefined}
                className="inline-flex h-10 items-center gap-2 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                data-testid="pax8-test"
              >
                {testing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Plug className="h-4 w-4" />
                )}
                {t("pax8Integration.testConnection")}
              </button>
              <button
                type="button"
                onClick={() => void handleSync()}
                aria-disabled={syncing || undefined}
                className="inline-flex h-10 items-center gap-2 rounded-md border px-4 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                data-testid="pax8-sync"
              >
                {syncing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
                {t("pax8Integration.syncNow")}
              </button>
              <Pax8DisconnectButton
                mappedCustomers={mappedCustomers}
                disabled={saving || testing}
                onDisconnected={handleDisconnected}
                onUncertain={checkDisconnected}
              />
              {credentialsTyped && (
                <p id="pax8-test-needs-save" className="text-xs text-muted-foreground" data-testid="pax8-test-needs-save">
                  {t("connectionCard.testNeedsSave")}
                </p>
              )}
            </>
          )}
          {testResult && (
            <span
              className={`inline-flex items-center gap-1 text-sm ${testResult.ok ? "text-success-ink" : "text-destructive-ink"}`}
              data-testid="pax8-test-result"
            >
              {testResult.ok ? (
                <CheckCircle2 className="h-4 w-4" />
              ) : (
                <AlertTriangle className="h-4 w-4" />
              )}
              {testResult.message}
            </span>
          )}
        </div>
      </div>

      {/* Sync status */}
      {isConfigured && (
        <div
          className="rounded-xl border bg-card p-6 shadow-xs"
          data-testid="pax8-sync-status"
        >
          <h2 className="text-lg font-semibold">
            {t("pax8Integration.syncStatus")}
          </h2>
          <div className="mt-4 space-y-2 text-sm">
            <div className="flex justify-between text-muted-foreground">
              <span>{t("pax8Integration.lastSync")}</span>
              <span className="text-foreground">
                {integration?.lastSyncAt
                  ? formatDateTime(integration.lastSyncAt)
                  : t("pax8Integration.never")}
              </span>
            </div>
            <div className="flex justify-between text-muted-foreground">
              <span>{t("common:labels.status")}</span>
              <span
                className={syncStatusColor}
                data-testid="pax8-sync-status-value"
              >
                {syncStatusLabel}
              </span>
            </div>
            {integration?.lastSyncError && (
              <div className="flex justify-between gap-4 text-muted-foreground">
                <span>{t("pax8Integration.lastError")}</span>
                <span
                  className="text-right text-destructive-ink"
                  data-testid="pax8-sync-error"
                >
                  {integration.lastSyncError}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Company mapping */}
      {isConfigured && (
        <div
          className="rounded-xl border bg-card p-6 shadow-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-semibold">
              {t("pax8Integration.companyMapping")}
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              {summary && (
                <span
                  className="rounded-full border bg-muted/40 px-2.5 py-0.5 text-xs text-muted-foreground"
                  data-testid="pax8-mapping-summary"
                >
                  {t("externalMatch.summary", {
                    unmapped: summary.unmapped,
                    suggested: summary.suggested,
                  })}
                </span>
              )}
              {reviewItems.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setStaleNotice(false);
                    setReviewOpen(true);
                  }}
                  className="h-8 rounded-md border px-3 text-xs font-medium hover:bg-muted"
                  data-testid="pax8-review-suggestions"
                >
                  {t("externalMatch.reviewButton", { count: reviewItems.length })}
                </button>
              )}
            </div>
          </div>
          <p className="mb-4 text-sm text-muted-foreground">
            {t("pax8Integration.mapEachPax8CompanyToABreezeOrganization")}
          </p>
          {newSinceSync > 0 && (
            <p
              className="mb-3 text-sm text-foreground"
              data-testid="pax8-sync-new-companies"
            >
              {t("externalMatch.newSinceSync", { count: newSinceSync })}
            </p>
          )}
          {staleNotice && (
            <p
              role="status"
              className="mb-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
              data-testid="pax8-review-stale"
            >
              {t("externalMatch.staleReview")}
            </p>
          )}
          <SuggestedMatchReviewModal
            open={reviewOpen}
            items={reviewItems}
            blocked={reviewBlocked}
            onConfirm={confirmBulk}
            onClose={() => setReviewOpen(false)}
            testIdPrefix="pax8"
          />
          <StateRegion label={t("pax8Integration.companyMapping")} className="space-y-4">
            {companiesError && companies.length > 0 && (
              <ReadFailed
                variant="warning"
                message={t("pax8Integration.companiesRefreshFailed")}
                retrying={companiesLoading}
                onRetry={async () => { await fetchCompanies(); }}
                testId="pax8-companies-refresh-failed"
              />
            )}
            {orgOptionsFailed && (
              <ReadFailed
                variant="warning"
                message={t("connectionCard.organizationsFailed")}
                onRetry={fetchOrgOptions}
                testId="pax8-org-options-failed"
              />
            )}
            <Pax8CompanyList
              companies={companies}
              loading={companiesLoading && companies.length === 0}
              error={companies.length === 0 ? companiesError : null}
              onRetry={() => void fetchCompanies()}
              onRead={fetchCompanies}
              organizations={orgOptions}
              savingIds={mappingCompanyIds}
              onMap={mapCompany}
            />
          </StateRegion>
        </div>
      )}

      {/* Subscriptions */}
      {isConfigured && (
        <div
          className="rounded-xl border bg-card p-6 shadow-xs"
        >
          <h2 className="text-lg font-semibold">
            {t("pax8Integration.subscriptions")}
          </h2>
          <p className="mb-4 text-sm text-muted-foreground">
            {t(
              "pax8Integration.subscriptionObservationDescription",
            )}
          </p>
          <Pax8SubscriptionList
            refreshToken={subscriptionsToken}
            organizations={orgOptions}
            onLink={setLinkingSub}
            onToggle={toggleSync}
            onUnlink={unlinkSubscription}
          />
          {linkingSub && integration && linkingSub.orgId && (
            <LinkSubscriptionPicker
              key={linkingSub.id}
              integrationId={integration.id}
              subscription={{
                id: linkingSub.id,
                orgId: linkingSub.orgId,
                productName: linkingSub.productName,
                quantity: linkingSub.quantity,
                unitPrice: linkingSub.unitPrice,
              }}
              onDone={() => {
                setLinkingSub(null);
                reloadSubscriptions();
              }}
              onCancel={() => setLinkingSub(null)}
            />
          )}
        </div>
      )}
    </div>
    </StateRegion>
  );
}
