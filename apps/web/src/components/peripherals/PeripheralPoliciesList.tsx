import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Plus, RefreshCw } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import { useOrgStore } from "../../stores/orgStore";
import PeripheralPolicyForm from "./PeripheralPolicyForm";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import AccessDenied from "../shared/AccessDenied";
import { EmptyState } from "../shared/EmptyState";
import { rowsIn } from "../security/readListBody";
import { formatNumber } from "../../lib/i18n/format";
import { navigateTo } from "../../lib/navigation";
import { ActionError, runAction } from "../../lib/runAction";
import { markHistoryEntry, replaceUrl } from "../../lib/replaceUrl";
import { useCloseWhenSiteLimited } from "../../lib/siteLimit";
import { readId, useHashParams } from "../../lib/useHashParams";
import { surfaceSyncWarning } from "../dnsSecurity/syncWarning";
import { oneValuePerField, valueOfField } from "../patches/oneValueFilter";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { FilterBar, useListFilterHash } from "../shared/filter";
import { ObjectList, type ListQueryState, type ListSource, type ObjectAction } from "../shared/list";
import OpenPolicy, { readStoredPolicy, storedPolicyUrl } from "./OpenPolicy";
import { POLICY_COLUMNS, peripheralPolicyColumns } from "./peripheralPolicyColumns";
import { POLICIES_HASH_PREFIX, POLICY_FILTER_VALUES, POLICY_LEGACY_KEYS, deviceClassLabel, policyActionLabel, peripheralPolicyFilterFields } from "./peripheralPolicyFilter";
import { PERIPHERAL_TABS, useMayChangePolicy, viewOf, type PeripheralPolicy } from "./peripheralView";
import ReadFailed from "../shared/ReadFailed";
import { LoadErrorState, NoMatchState, StateRegion, loadErrorFromThrown, readBody, useRead } from "../shared/states";
import { showToast } from "../shared/Toast";
import { UnsavedFormsContext, useUnsavedForms } from "../settings/unsavedForms";

/** The most policies one answer holds. */
const MOST = 500;

/** Set on the history entry of a policy that was opened from this list: closing it steps back to the list. */
const OPENED_HERE = "peripheralPolicyOpenedFromList";

interface PolicyList {
  policies: PeripheralPolicy[];
  total: number;
}

const NO_POLICIES: PeripheralPolicy[] = [];

/** The server has applied the filter; the search is over the rows it sent. */
const matchesSearch = (policy: PeripheralPolicy, { search }: ListQueryState): boolean =>
  policy.name.toLowerCase().includes(search.trim().toLowerCase());

export default function PeripheralPoliciesList() {
  const { t } = useTranslation("peripherals");
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  // What POST /peripherals/policies asks for: it creates and updates.
  const { mayWrite: canWrite, siteLimited, mayChange } = useMayChangePolicy();
  const [creating, setCreating] = useState(false);
  const [switching, setSwitching] = useState<PeripheralPolicy | null>(null);
  const [busy, setBusy] = useState(false);
  useCloseWhenSiteLimited(siteLimited, creating || switching !== null, () => {
    setCreating(false);
    setSwitching(null);
  });
  // A question is about a policy of the organization it was asked in.
  useEffect(() => setSwitching(null), [currentOrgId]);

  // The open policy and the list's own state are in the address: `#policies&policy=<id>&policies.sort=name.asc`.
  const [params, setParams] = useHashParams(PERIPHERAL_TABS);
  const openId = readId(params, "policy") ?? null;
  const supports = useMemo(() => oneValuePerField(POLICY_FILTER_VALUES, t("peripheralPoliciesList.filterNotHere")), [t]);
  const fields = useMemo(() => peripheralPolicyFilterFields(t), [t]);
  const filterState = useListFilterHash({ hashPrefix: POLICIES_HASH_PREFIX, knownTabs: PERIPHERAL_TABS, legacyKeys: POLICY_LEGACY_KEYS, supports });
  const query = new URLSearchParams();
  for (const field of ["deviceClass", "action", "isActive"] as const) {
    const value = valueOfField(filterState.filter, field);
    if (value) query.set(field, value);
  }
  const filtered = query.size > 0;
  query.set("limit", String(MOST));
  // The organization is part of the question: policies read for another one never stand in for these.
  const question = filterState.ready && !filterState.held ? JSON.stringify([currentOrgId, query.toString()]) : null;
  const read = useRead<PolicyList>(question, async (_key, signal) => {
    const body = await readBody<PeripheralPolicy[] | { data?: PeripheralPolicy[]; pagination?: { total?: number } }>(
      await fetchWithAuth(`/peripherals/policies?${query.toString()}`, { signal }),
    );
    const policies = Array.isArray(body) ? body : rowsIn(body.data);
    return { policies, total: (Array.isArray(body) ? undefined : body.pagination?.total) ?? policies.length };
  }, { keepOnFailure: ({ policies }) => policies.length > 0 });
  const policies = read.data?.policies ?? NO_POLICIES;
  const total = read.data?.total ?? 0;
  // The server sent the first ones only: an order of these would look like one of all.
  const cut = total > policies.length;

  // Back and links ask before they drop what was typed into the form.
  const { register, leaveViewDialog } = useUnsavedForms({ view: `policies/${openId ?? ""}`, viewOf });

  const clicked = useRef<string | null>(null);
  const handleOpen = useCallback((policyId: string, event: MouseEvent) => {
    if (!event.metaKey && !event.ctrlKey && !event.shiftKey) clicked.current = policyId;
  }, []);
  useEffect(() => {
    if (openId && openId === clicked.current) markHistoryEntry({ [OPENED_HERE]: true });
    if (openId) clicked.current = null;
  }, [openId]);

  const handleFormClose = (refresh?: boolean) => {
    setCreating(false);
    if (openId) {
      const openedHere = Boolean((window.history.state as Record<string, unknown> | null)?.[OPENED_HERE]);
      // At once: the form is gone before the step back is checked for unsaved ones.
      flushSync(() => setParams({ policy: null }));
      // The entry before this one is the list already: without this step the next Back would seem to do nothing.
      if (openedHere) {
        // That entry does not know the search, the filters and the order chosen beside the form. Before any other
        // listener reads the address, it gets them.
        const { pathname, search, hash } = window.location;
        window.addEventListener("popstate", () => {
          if (window.location.pathname === pathname) replaceUrl(`${pathname}${search}${hash}`);
        }, { once: true, capture: true });
        window.history.back();
      }
    }
    if (refresh) read.reload();
  };

  // Switching on sends the whole rule, so the question is about the stored one: the row may be older.
  const asking = useRef(false);
  const askSwitch = async (policy: PeripheralPolicy) => {
    if (policy.isActive) return setSwitching(policy);
    if (asking.current) return;
    asking.current = true;
    const askedFor = currentOrgId;
    try {
      const stored = await readStoredPolicy(storedPolicyUrl(policy.id));
      if (useOrgStore.getState().currentOrgId !== askedFor) return;
      if (stored.isActive) read.reload();
      else setSwitching(stored);
    } catch (err) {
      // Null: the session ended, and the login page takes over.
      if (loadErrorFromThrown(err) && useOrgStore.getState().currentOrgId === askedFor) showToast({ type: "error", message: t("peripheralPoliciesList.openFailed") });
    } finally {
      asking.current = false;
    }
  };

  const switchPolicy = async () => {
    if (!switching || busy) return;
    const { id, name, deviceClass, action, isActive } = switching;
    setBusy(true);
    try {
      surfaceSyncWarning(await runAction({
        request: () => isActive
          ? fetchWithAuth(`/peripherals/policies/${id}/disable`, { method: "POST" })
          : fetchWithAuth("/peripherals/policies", {
              method: "POST",
              body: JSON.stringify({ id, name, deviceClass, action, isActive: true }),
            }),
        errorFallback: t("peripheralPolicyForm.errors.save"),
        successMessage: t(/* i18n-dynamic */ `peripheralPoliciesList.switch.${isActive ? "offDone" : "onDone"}`, { name }),
        onUnauthorized: () => void navigateTo("/login", { replace: true }),
      }));
      setSwitching(null);
      read.reload();
    } catch (err) {
      // runAction said what went wrong; the question stays for another try.
      if (!(err instanceof ActionError)) throw err;
    } finally {
      setBusy(false);
    }
  };

  const columns = useMemo(() => peripheralPolicyColumns({
    t,
    orgName: (orgId) => organizations.find(({ id }) => id === orgId)?.name,
    openId,
    onOpen: handleOpen,
    sortDisabledReason: cut ? t("peripheralPoliciesList.sortCut") : undefined,
  }), [t, organizations, openId, handleOpen, cut]);

  const actions: ObjectAction<PeripheralPolicy, never>[] = [{
    id: "switch",
    label: t("peripheralPoliciesList.switch.off"),
    rowLabel: (policy) => (policy.isActive ? t("peripheralPoliciesList.switch.off") : t("peripheralPoliciesList.switch.on")),
    accessibleName: (policy) => (policy.isActive
      ? t("peripheralPoliciesList.switch.offNamed", { name: policy.name })
      : t("peripheralPoliciesList.switch.onNamed", { name: policy.name })),
    permission: "organizations:write",
    primary: true,
    surfaces: ["row"],
    visibleFor: mayChange,
    appliesTo: () => true,
    run: async (targets) => {
      const policy = targets.mode === "ids" ? policies.find(({ id }) => id === targets.ids[0]) : undefined;
      if (policy) await askSwitch(policy);
    },
  }];

  const source: ListSource<PeripheralPolicy, never> = {
    kind: "static", whole: true, rows: policies, supports, matches: matchesSearch,
    loading: read.loading,
    error: read.data === null ? read.error : null,
    onRetry: read.reload,
  };
  const noMatch = (
    <NoMatchState object={t("common:stateParts.objects.peripheralPolicies")} onClearFilters={filterState.clearFilters} testId="peripheral-policies-no-match" />
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          onClick={read.reload}
          aria-label={t("common:actions.refresh")}
          className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
        </button>
        {canWrite && (
          <button
            type="button"
            onClick={() => setCreating(true)}
            data-testid="peripheral-policies-create"
            className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {t("peripheralPoliciesList.createPolicy")}
          </button>
        )}
      </div>

      {/* Above the table: what it says of a policy that cannot be opened is not below 500 rows. */}
      <UnsavedFormsContext.Provider value={register}>
        {openId
          ? <OpenPolicy key={openId} id={openId} onClose={handleFormClose} />
          : creating && canWrite && <PeripheralPolicyForm key="new" onClose={handleFormClose} />}
      </UnsavedFormsContext.Provider>

      {/* A failed refresh keeps the rows under it. */}
      {read.data && read.error && (
        <StateRegion label={t("peripheralPage.tabs.policies")}>
          <ReadFailed
            variant="warning"
            message={t("common:stateParts.error.refreshFailed")}
            onRetry={read.reload}
            retrying={read.loading}
            testId="peripheral-policies-stale"
            retryTestId="peripheral-policies-stale-retry"
          />
        </StateRegion>
      )}
      {cut && (
        <p className="text-sm text-warning-ink" data-testid="peripheral-policies-cut">
          {t("peripheralPoliciesList.more", { shown: formatNumber(policies.length), total: formatNumber(total) })}
        </p>
      )}
      <ObjectList<PeripheralPolicy, never>
        listId="peripheral-policies"
        hashPrefix={POLICIES_HASH_PREFIX}
        label={t("peripheralPage.tabs.policies")}
        object={t("common:stateParts.objects.peripheralPolicies")}
        columns={columns}
        defaultColumns={POLICY_COLUMNS}
        source={source}
        // An order saved or linked earlier does not apply to a part of the policies.
        sortAllowed={() => !cut}
        filterState={filterState}
        getRowId={(policy) => policy.id}
        getRowLabel={(policy) => policy.name}
        rowSelection={false}
        actions={actions}
        toolbar={(list) => (
          <FilterBar
            state={list}
            fields={fields}
            supports={supports}
            advanced={false}
            search={{ scope: cut ? t("peripheralPoliciesList.searchCut") : t("peripheralPoliciesList.search"), wait: false }}
            testId="peripheral-policies-filter"
          />
        )}
        states={{
          // The server leaves out what the filter does not match, so no row at all can be its doing.
          empty: filtered || filterState.search !== "" ? noMatch : (
            <EmptyState
              title={t("peripheralPoliciesList.empty")}
              testId="peripheral-policies-none"
              action={canWrite && (
                <button
                  type="button"
                  onClick={() => setCreating(true)}
                  data-testid="peripheral-policies-none-create"
                  className="rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
                >
                  {t("peripheralPoliciesList.createPolicy")}
                </button>
              )}
            />
          ),
          noMatch,
          error: read.error && (
            <LoadErrorState error={read.error} onRetry={read.reload} title={t("peripheralPoliciesList.errors.fetch")} testId="peripheral-policies-error" />
          ),
          forbidden: <AccessDenied testId="peripheral-policies-denied" />,
        }}
        testId="peripheral-policies"
      />

      {leaveViewDialog}
      {switching && canWrite && (
        <ConfirmDialog
          open
          variant="warning"
          onClose={() => setSwitching(null)}
          onConfirm={() => void switchPolicy()}
          isLoading={busy}
          title={t(/* i18n-dynamic */ `peripheralPoliciesList.switch.${switching.isActive ? "offTitle" : "onTitle"}`, { name: switching.name })}
          message={[
            t(/* i18n-dynamic */ `peripheralPoliciesList.switch.${switching.isActive ? "offMessage" : "onMessage"}`, {
              name: switching.name,
              deviceClass: deviceClassLabel(t, switching.deviceClass),
              action: policyActionLabel(t, switching.action),
            }),
            switching.orgId === null ? t("peripheralPoliciesList.switch.everyOrganization") : "",
          ].filter(Boolean).join(" ")}
          confirmLabel={t(/* i18n-dynamic */ `peripheralPoliciesList.switch.${switching.isActive ? "off" : "on"}`)}
          confirmTestId="peripheral-policy-switch-confirm"
        />
      )}
    </div>
  );
}
