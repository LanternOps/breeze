import { useState } from "react";
import { Layers, Plus, RefreshCw, Globe } from "lucide-react";
import { fetchWithAuth } from "../../stores/auth";
import PeripheralPolicyForm from "./PeripheralPolicyForm";
import { FilterSelect } from "../shared/FilterSelect";
import { useTranslation } from "react-i18next";
import { EmptyState } from "../shared/EmptyState";
import { rowsIn } from "../security/readListBody";
import { usePermissions } from "../../lib/permissions";
import { NoMatchState, ReadRegion, readBody, useRead } from "../shared/states";

type PeripheralPolicy = {
  id: string;
  // null = partner-wide ("All organizations") policy (#2131)
  orgId?: string | null;
  name: string;
  deviceClass: string;
  action: string;
  isActive: boolean;
  exceptions?: Array<Record<string, unknown>>;
  targetType?: string;
  targetIds?: {
    siteIds?: string[];
    groupIds?: string[];
    deviceIds?: string[];
  } | null;
  createdAt?: string;
};

const deviceClassBadge: Record<string, string> = {
  storage: "bg-blue-500/20 text-blue-700 border-blue-500/40",
  all_usb: "bg-purple-500/20 text-purple-700 border-purple-500/40",
  bluetooth: "bg-indigo-500/20 text-indigo-700 border-indigo-500/40",
  thunderbolt: "bg-amber-500/20 text-amber-700 border-amber-500/40",
};

const actionBadge: Record<string, string> = {
  allow: "bg-success/15 text-success border-success/30",
  block: "bg-destructive/15 text-destructive border-destructive/30",
  read_only: "bg-warning/15 text-warning border-warning/30",
  alert: "bg-warning/15 text-warning border-warning/30",
};

export default function PeripheralPoliciesList() {
  const { t } = useTranslation("peripherals");
  const { can } = usePermissions();
  // What POST /peripherals/policies asks for: it creates and updates.
  const canWrite = can("organizations", "write");
  const [showForm, setShowForm] = useState(false);
  const [editingPolicy, setEditingPolicy] = useState<PeripheralPolicy | null>(
    null,
  );

  // Filters
  const [filterClass, setFilterClass] = useState("");
  const [filterAction, setFilterAction] = useState("");
  const [filterActive, setFilterActive] = useState("");
  const params = new URLSearchParams();
  if (filterClass) params.set("deviceClass", filterClass);
  if (filterAction) params.set("action", filterAction);
  if (filterActive) params.set("isActive", filterActive);
  const query = params.toString();
  const read = useRead(`/peripherals/policies${query ? `?${query}` : ""}`, async (url, signal) => {
    const body = await readBody<PeripheralPolicy[] | { data?: PeripheralPolicy[] }>(await fetchWithAuth(url, { signal }));
    return Array.isArray(body) ? body : rowsIn(body.data);
  }, { keepOnFailure: (rows) => rows.length > 0 });
  const clearFilters = () => {
    setFilterClass("");
    setFilterAction("");
    setFilterActive("");
  };
  const openCreate = () => {
    setEditingPolicy(null);
    setShowForm(true);
  };

  const handleFormClose = (refresh?: boolean) => {
    setShowForm(false);
    setEditingPolicy(null);
    if (refresh) read.reload();
  };

  const handleRowClick = (policy: PeripheralPolicy) => {
    setEditingPolicy(policy);
    setShowForm(true);
  };

  return (
    <div className="space-y-4">
      {/* Filter bar */}
      <div className="flex flex-wrap items-center gap-3">
        <FilterSelect
          label={t("peripheralPoliciesList.classFilterLabel")}
          value={filterClass}
          onChange={(e) => setFilterClass(e.target.value)}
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
          onChange={(e) => setFilterAction(e.target.value)}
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
          onChange={(e) => setFilterActive(e.target.value)}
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
              onClick={openCreate}
              data-testid="peripheral-policies-create"
              className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              <Plus className="h-4 w-4" />
              {t("peripheralPoliciesList.createPolicy")}
            </button>
          )}
        </div>
      </div>

      {/* Table */}
      <ReadRegion
        read={read}
        label={t("peripheralPage.tabs.policies")}
        errorTitle={t("peripheralPoliciesList.errors.fetch")}
        layout="rows"
        testId="peripheral-policies"
      >
        {(policies) => policies.length === 0 ? (
          query ? (
            <NoMatchState object={t('common:stateParts.objects.peripheralPolicies')} onClearFilters={clearFilters} testId="peripheral-policies-no-match" />
          ) : (
            <EmptyState
              title={t("peripheralPoliciesList.empty")}
              testId="peripheral-policies-none"
              action={canWrite && (
                <button
                  type="button"
                  onClick={openCreate}
                  data-testid="peripheral-policies-none-create"
                  className="rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
                >
                  {t("peripheralPoliciesList.createPolicy")}
                </button>
              )}
            />
          )
        ) : (
      <div className="rounded-lg border bg-card shadow-xs">
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">{t("common:labels.name")}</th>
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
                </tr>
              </thead>
              <tbody className="divide-y">
                {policies.map((policy) => (
                  <tr
                    key={policy.id}
                    className={`text-sm hover:bg-muted/30 transition ${canWrite ? "cursor-pointer" : ""}`}
                    onClick={canWrite ? () => handleRowClick(policy) : undefined}
                  >
                    <td className="px-4 py-3 font-medium">
                      <div className="flex items-center gap-2">
                        <span>{policy.name}</span>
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
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${policy.isActive ? "bg-success/15 text-success border-success/30" : "bg-muted text-muted-foreground border-border"}`}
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
                        ? new Date(policy.createdAt).toLocaleDateString()
                        : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
      </div>
        )}
      </ReadRegion>

      {showForm && (
        <PeripheralPolicyForm
          policy={editingPolicy}
          onClose={handleFormClose}
        />
      )}
    </div>
  );
}
