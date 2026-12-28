import { useEffect, useRef, useState } from "react";
import { Layers, Plus, RefreshCw } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import PeripheralPolicyForm from "./PeripheralPolicyForm";
import { FilterSelect } from "../shared/FilterSelect";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { EmptyState } from "../shared/EmptyState";
import { rowsIn } from "../security/readListBody";
import { formatDate } from "../../lib/dateTimeFormat";
import { formatNumber } from "../../lib/i18n/format";
import { navigateTo } from "../../lib/navigation";
import { ActionError, runAction } from "../../lib/runAction";
import { markHistoryEntry } from "../../lib/replaceUrl";
import { readChoice, readId, useHashParams } from "../../lib/useHashParams";
import { surfaceSyncWarning } from "../dnsSecurity/syncWarning";
import { RowOrganization, useShowRowOrganization } from "../security/RowOrganization";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import HashLink from "../shared/HashLink";
import { PERIPHERAL_TABS, policyHash, useMayChangePolicy, type PeripheralPolicy } from "./peripheralView";
import { ErrorState, MissingValue, NoMatchState, ReadRegion, loadErrorFromThrown, readBody, useRead } from "../shared/states";
import { showToast } from "../shared/Toast";
import { UnsavedFormsContext, useUnsavedForms } from "../settings/unsavedForms";
import { parseHashGrammar } from "../../lib/hashParams";

/** The most policies one answer holds. */
const MOST = 500;

const CLASSES = ["storage", "all_usb", "bluetooth", "thunderbolt"] as const;
const ACTIONS = ["allow", "block", "read_only", "alert"] as const;
/** Set on the history entry of a policy that was opened from this list: closing it steps back to the list. */
const OPENED_HERE = "peripheralPolicyOpenedFromList";

interface PolicyList {
  policies: PeripheralPolicy[];
  total: number;
}

const deviceClassBadge: Record<string, string> = {
  storage: "bg-blue-500/20 text-blue-700 border-blue-500/40",
  all_usb: "bg-purple-500/20 text-purple-700 border-purple-500/40",
  bluetooth: "bg-indigo-500/20 text-indigo-700 border-indigo-500/40",
  thunderbolt: "bg-amber-500/20 text-amber-700 border-amber-500/40",
};

const actionBadge: Record<string, string> = {
  allow: "bg-success/15 text-success-ink border-success/30",
  block: "bg-destructive/15 text-destructive-ink border-destructive/30",
  read_only: "bg-warning/15 text-warning-ink border-warning/30",
  alert: "bg-warning/15 text-warning-ink border-warning/30",
};

const storedPolicyUrl = (id: string) => `/peripherals/policies/${encodeURIComponent(id)}`;
const readStoredPolicy = async (url: string, signal?: AbortSignal) =>
  (await readBody<{ data: PeripheralPolicy }>(await fetchWithAuth(url, { signal }))).data;

/** What an address shows: a tab, and on it a policy or none. */
const viewOf = (hash: string) => {
  const { tab, params } = parseHashGrammar(hash, PERIPHERAL_TABS);
  return `${tab ?? "policies"}/${params.policy?.[0] ?? ""}`;
};

/**
 * The form of the policy that the address names, as it is stored now: a row of the list may
 * be older than a colleague's change, and saving it would undo that. It keeps the one it was
 * opened with; opened again, it is read again.
 */
function OpenPolicy({ id, onClose }: { id: string; onClose: (refresh?: boolean) => void }) {
  const { t } = useTranslation("peripherals");
  const { mayChange } = useMayChangePolicy();
  const stored = useRead(storedPolicyUrl(id), readStoredPolicy);
  const opened = useRef<PeripheralPolicy | null>(null);
  opened.current ??= stored.data;
  if (opened.current) {
    return mayChange(opened.current)
      ? <PeripheralPolicyForm policy={opened.current} onClose={onClose} />
      : <p role="status" className="text-sm text-muted-foreground">{t("peripheralPoliciesList.partnerWideOnly", { policy: opened.current.name })}</p>;
  }
  return stored.error && <ErrorState title={t("peripheralPoliciesList.openFailed")} onRetry={stored.reload} testId="peripheral-policy-open-error" />;
}

export default function PeripheralPoliciesList() {
  const { t } = useTranslation("peripherals");
  // What POST /peripherals/policies asks for: it creates and updates.
  const { mayWrite: canWrite, mayChange } = useMayChangePolicy();
  const showOrg = useShowRowOrganization();
  const [creating, setCreating] = useState(false);
  const [switching, setSwitching] = useState<PeripheralPolicy | null>(null);
  const [busy, setBusy] = useState(false);

  // The filters and the open policy are in the address: `#policies&action=block&policy=<id>`.
  const [params, setParams] = useHashParams(PERIPHERAL_TABS);
  const filterClass = readChoice(params, "class", CLASSES) ?? "";
  const filterAction = readChoice(params, "action", ACTIONS) ?? "";
  const filterActive = readChoice(params, "active", ["true", "false"]) ?? "";
  const openId = readId(params, "policy") ?? null;
  const search = new URLSearchParams();
  if (filterClass) search.set("deviceClass", filterClass);
  if (filterAction) search.set("action", filterAction);
  if (filterActive) search.set("isActive", filterActive);
  const filtered = search.toString() !== "";
  search.set("limit", String(MOST));
  const read = useRead<PolicyList>(params && `/peripherals/policies?${search.toString()}`, async (url, signal) => {
    const body = await readBody<PeripheralPolicy[] | { data?: PeripheralPolicy[]; pagination?: { total?: number } }>(await fetchWithAuth(url, { signal }));
    const policies = Array.isArray(body) ? body : rowsIn(body.data);
    return { policies, total: (Array.isArray(body) ? undefined : body.pagination?.total) ?? policies.length };
  }, { keepOnFailure: ({ policies }) => policies.length > 0 });
  const clearFilters = () => setParams({ class: null, action: null, active: null });

  // Back and links ask before they drop what was typed into the form.
  const { register, leaveViewDialog } = useUnsavedForms({ view: `policies/${openId ?? ""}`, viewOf });
  const inList = read.data?.policies.some(({ id }) => id === openId);

  const clicked = useRef<string | null>(null);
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
      if (openedHere) window.history.back();
    }
    if (refresh) read.reload();
  };

  // Switching on sends the whole rule, so the question is about the stored one: the row may be older.
  const asking = useRef(false);
  const askSwitch = async (policy: PeripheralPolicy) => {
    if (policy.isActive) return setSwitching(policy);
    if (asking.current) return;
    asking.current = true;
    try {
      const stored = await readStoredPolicy(storedPolicyUrl(policy.id));
      if (stored.isActive) read.reload();
      else setSwitching(stored);
    } catch (err) {
      // Null: the session ended, and the login page takes over.
      if (loadErrorFromThrown(err)) showToast({ type: "error", message: t("peripheralPoliciesList.openFailed") });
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

  return (
    <div className="space-y-4">
      {/* Filter bar */}
      <div className="flex flex-wrap items-center gap-3">
        <FilterSelect
          label={t("peripheralPoliciesList.classFilterLabel")}
          value={filterClass}
          onChange={(e) => setParams({ class: e.target.value || null })}
          className="h-9"
        >
          <option value="">{t("peripheralPoliciesList.allClasses")}</option>
          <option value="storage">
            {t("peripheralPoliciesList.classes.storage")}
          </option>
          <option value="all_usb">
            {t("peripheralPoliciesList.classes.all_usb")}
          </option>
          <option value="bluetooth">
            {t("peripheralPoliciesList.classes.bluetooth")}
          </option>
          <option value="thunderbolt">
            {t("peripheralPoliciesList.classes.thunderbolt")}
          </option>
        </FilterSelect>
        <FilterSelect
          label={t("peripheralPoliciesList.actionFilterLabel")}
          value={filterAction}
          onChange={(e) => setParams({ action: e.target.value || null })}
          className="h-9"
        >
          <option value="">{t("peripheralPoliciesList.allActions")}</option>
          <option value="allow">
            {t("peripheralPoliciesList.actions.allow")}
          </option>
          <option value="block">
            {t("peripheralPoliciesList.actions.block")}
          </option>
          <option value="read_only">
            {t("peripheralPoliciesList.actions.read_only")}
          </option>
          <option value="alert">
            {t("peripheralPoliciesList.actions.alert")}
          </option>
        </FilterSelect>
        <FilterSelect
          label={t("peripheralPoliciesList.statusFilterLabel")}
          value={filterActive}
          onChange={(e) => setParams({ active: e.target.value || null })}
          className="h-9"
        >
          <option value="">{t("peripheralPoliciesList.allStatus")}</option>
          <option value="true">{t("common:states.active")}</option>
          <option value="false">{t("common:states.inactive")}</option>
        </FilterSelect>
        <div className="ml-auto flex gap-2">
          <button
            type="button"
            onClick={read.reload}
            aria-label={t("common:actions.refresh")}
            className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
          {canWrite && (
            <button
              type="button"
              onClick={() => setCreating(true)}
              data-testid="peripheral-policies-create"
              className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              <Plus className="h-4 w-4" />
              {t("peripheralPoliciesList.createPolicy")}
            </button>
          )}
        </div>
      </div>

      {/* Above the table: what it says of a policy that cannot be opened is not below 500 rows. */}
      <UnsavedFormsContext.Provider value={register}>
        {canWrite && openId
          ? <OpenPolicy key={openId} id={openId} onClose={handleFormClose} />
          : creating && <PeripheralPolicyForm key="new" onClose={handleFormClose} />}
      </UnsavedFormsContext.Provider>

      {/* Table */}
      <ReadRegion
        read={read}
        label={t("peripheralPage.tabs.policies")}
        errorTitle={t("peripheralPoliciesList.errors.fetch")}
        layout="rows"
        testId="peripheral-policies"
      >
        {({ policies, total }) => policies.length === 0 ? (
          filtered ? (
            <NoMatchState object={t('common:stateParts.objects.peripheralPolicies')} onClearFilters={clearFilters} testId="peripheral-policies-no-match" />
          ) : (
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
          )
        ) : (
      <div className="space-y-2">
      {openId && !inList && !canWrite && <p role="status" className="text-sm text-muted-foreground">{t("peripheralPoliciesList.notListed")}</p>}
      <div className="rounded-lg border bg-card shadow-xs">
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">{t("common:labels.name")}</th>
                  {showOrg && <th className="px-4 py-3">{t("common:labels.organization")}</th>}
                  <th className="px-4 py-3">
                    {t("peripheralPoliciesList.columns.deviceClass")}
                  </th>
                  <th className="px-4 py-3">
                    {t("peripheralPoliciesList.columns.action")}
                  </th>
                  <th className="px-4 py-3">{t("common:states.active")}</th>
                  <th className="px-4 py-3">
                    {t("peripheralPoliciesList.columns.exceptions")}
                  </th>
                  <th className="px-4 py-3">
                    {t("peripheralPoliciesList.columns.created")}
                  </th>
                  {canWrite && <th className="sticky right-0 bg-muted px-4 py-3"><span className="sr-only">{t("common:labels.actions")}</span></th>}
                </tr>
              </thead>
              <tbody className="divide-y">
                {policies.map((policy) => (
                  <tr
                    key={policy.id}
                    aria-current={policy.id === openId ? "true" : undefined}
                    className="text-sm transition hover:bg-muted/30 aria-[current=true]:bg-primary/5"
                  >
                    <td className="px-4 py-3 font-medium">
                      <div className="flex items-center gap-2">
                        {mayChange(policy)
                          ? <HashLink hash={policyHash(policy.id, window.location.hash)} onClick={(e) => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey) clicked.current = policy.id; }} className="text-primary hover:underline">{policy.name}</HashLink>
                          : <span>{policy.name}</span>}
                        {policy.orgId === null && (
                          <span
                            className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                            title={t("peripheralPoliciesList.partnerWideTitle")}
                            data-testid="peripheral-policy-partner-wide-badge"
                          >
                            <Layers className="h-3 w-3" />
                            {t("peripheralPoliciesList.allOrgs")}
                          </span>
                        )}
                      </div>
                    </td>
                    {showOrg && (
                      <td className="px-4 py-3">
                        {policy.orgId === null ? <MissingValue reason="notApplicable" /> : <RowOrganization orgId={policy.orgId} />}
                      </td>
                    )}
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${deviceClassBadge[policy.deviceClass] ?? "bg-muted text-muted-foreground"}`}
                      >
                        {t(
                          /* i18n-dynamic */ `peripheralPoliciesList.classes.${policy.deviceClass}`,
                          {
                            defaultValue: policy.deviceClass.replace("_", " "),
                          },
                        )}{" "}
                        {/* i18n-dynamic */}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${actionBadge[policy.action] ?? "bg-muted text-muted-foreground"}`}
                      >
                        {t(/* i18n-dynamic */ `peripheralPoliciesList.actions.${policy.action}`, {
                          defaultValue: policy.action.replace("_", " "),
                        })}{" "}
                        {/* i18n-dynamic */}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${policy.isActive ? "bg-success/15 text-success-ink border-success/30" : "bg-muted text-muted-foreground border-border"}`}
                      >
                        {policy.isActive
                          ? t("common:labels.yes")
                          : t("common:labels.no")}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {policy.exceptions?.length ?? 0}
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {policy.createdAt
                        ? formatDate(policy.createdAt)
                        : <MissingValue reason="unknown" />}
                    </td>
                    {canWrite && (
                      <td className="sticky right-0 whitespace-nowrap bg-card px-4 py-1.5 text-right">
                        {mayChange(policy) && (
                          <button
                            type="button"
                            onClick={() => void askSwitch(policy)}
                            aria-label={t(/* i18n-dynamic */ `peripheralPoliciesList.switch.${policy.isActive ? "offNamed" : "onNamed"}`, { name: policy.name })}
                            data-testid={`peripheral-policy-switch-${policy.id}`}
                            className="inline-flex h-8 items-center rounded-md border bg-background px-3 text-xs font-medium hover:bg-muted"
                          >
                            {t(/* i18n-dynamic */ `peripheralPoliciesList.switch.${policy.isActive ? "off" : "on"}`)}
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
      </div>
      {total > policies.length && (
        <p className="text-sm text-muted-foreground">
          {t("peripheralPoliciesList.more", { shown: formatNumber(policies.length), total: formatNumber(total) })}
        </p>
      )}
      </div>
        )}
      </ReadRegion>

      {leaveViewDialog}
      {switching && (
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
              deviceClass: t(/* i18n-dynamic */ `peripheralPoliciesList.classes.${switching.deviceClass}`),
              action: t(/* i18n-dynamic */ `peripheralPoliciesList.actions.${switching.action}`),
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
