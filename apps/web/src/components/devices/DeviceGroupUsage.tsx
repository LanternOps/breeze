import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchWithAuth } from "@/stores/auth";
import { UsageLine, type UsageList } from "./DeviceGroupReportUsage";

/**
 * The policies assigned to a device group, and the automations and other
 * groups' rules that name it, for the group delete confirmation (#14313).
 * `GET /device-groups/:id/usage` counts only the ones the person can read.
 * Deleting stays allowed.
 */
type GroupUsage = { policies?: UsageList; automations?: UsageList; groups?: UsageList };

export function DeviceGroupUsage({ groupId }: { groupId: string }) {
  const { t } = useTranslation("devices");
  const [usage, setUsage] = useState<GroupUsage | "unavailable" | null>(null);

  useEffect(() => {
    let cancelled = false;
    setUsage(null);
    fetchWithAuth(`/device-groups/${groupId}/usage`)
      .then(async (response) => {
        if (!response.ok) throw new Error(`group usage answered ${response.status}`);
        const body = (await response.json()) as { data?: GroupUsage };
        if (!cancelled) setUsage(body.data ?? {});
      })
      .catch((error: unknown) => {
        console.error("[DeviceGroupUsage] could not read what uses the group", error);
        if (!cancelled) setUsage("unavailable");
      });
    return () => {
      cancelled = true;
    };
  }, [groupId]);

  if (usage === null) return null;
  if (usage === "unavailable") {
    return (
      <p data-testid="delete-group-usage-unavailable" className="mt-4 text-sm text-muted-foreground">
        {t("deviceGroupsPage.usageUnavailable")}
      </p>
    );
  }

  const policies = usage.policies?.count ? usage.policies : undefined;
  const automations = usage.automations?.count ? usage.automations : undefined;
  const groups = usage.groups?.count ? usage.groups : undefined;
  if (!policies && !automations && !groups) return null;
  return (
    <div data-testid="delete-group-usage" className="mt-4 space-y-1 rounded-md border bg-muted/40 px-3 py-2 text-sm">
      {policies && (
        <UsageLine
          label={t("deviceGroupsPage.policiesUsingGroup", { count: policies.count })}
          list={policies}
          href={(id) => `/configuration-policies/${id}`}
        />
      )}
      {automations && (
        <UsageLine
          label={t("deviceGroupsPage.automationsUsingGroup", { count: automations.count })}
          list={automations}
          href={(id) => `/jobs/${id}`}
        />
      )}
      {groups && (
        <UsageLine
          label={t("deviceGroupsPage.groupRulesUsingGroup", { count: groups.count })}
          list={groups}
          href={() => "/devices/groups"}
        />
      )}
      {policies && <p className="text-muted-foreground">{t("deviceGroupsPage.usagePolicyRemoved")}</p>}
      {(automations || groups) && <p className="text-muted-foreground">{t("deviceGroupsPage.usageKeepsGroup")}</p>}
    </div>
  );
}
