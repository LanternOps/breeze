import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchWithAuth } from "@/stores/auth";

/**
 * The reports and report series that name a device group, for the group delete
 * confirmation (#14717). `GET /device-groups/:id/report-usage` counts only the
 * ones the person can read, and answers neither list to someone who cannot
 * read reports. Deleting stays allowed; each of these fails its next run until
 * another group is chosen.
 */
export type UsageList = { count: number; items: Array<{ id: string; name: string }> };
type GroupReportUsage = { reports?: UsageList; reportSeries?: UsageList };

export function UsageLine({ label, list, href }: { label: string; list: UsageList; href: (id: string) => string }) {
  const { t } = useTranslation("devices");
  const more = list.count - list.items.length;
  return (
    <p>
      {label}{" "}
      {list.items.map((item, index) => (
        <span key={item.id}>
          {index > 0 && ", "}
          <a href={href(item.id)} className="font-medium text-primary hover:underline">{item.name}</a>
        </span>
      ))}
      {more > 0 && <> {t("deviceGroupsPage.reportUsageMore", { count: more })}</>}
    </p>
  );
}

export function DeviceGroupReportUsage({ groupId }: { groupId: string }) {
  const { t } = useTranslation("devices");
  const [usage, setUsage] = useState<GroupReportUsage | "unavailable" | null>(null);

  useEffect(() => {
    let cancelled = false;
    setUsage(null);
    fetchWithAuth(`/device-groups/${groupId}/report-usage`)
      .then(async (response) => {
        if (!response.ok) throw new Error(`report usage answered ${response.status}`);
        const body = (await response.json()) as { data?: GroupReportUsage };
        if (!cancelled) setUsage(body.data ?? {});
      })
      .catch((error: unknown) => {
        console.error("[DeviceGroupReportUsage] could not read the reports that use the group", error);
        if (!cancelled) setUsage("unavailable");
      });
    return () => {
      cancelled = true;
    };
  }, [groupId]);

  if (usage === null) return null;
  if (usage === "unavailable") {
    return (
      <p data-testid="delete-group-report-usage-unavailable" className="mt-4 text-sm text-muted-foreground">
        {t("deviceGroupsPage.reportUsageUnavailable")}
      </p>
    );
  }

  const reports = usage.reports?.count ? usage.reports : undefined;
  const series = usage.reportSeries?.count ? usage.reportSeries : undefined;
  if (!reports && !series) return null;
  return (
    <div data-testid="delete-group-report-usage" className="mt-4 space-y-1 rounded-md border bg-muted/40 px-3 py-2 text-sm">
      {reports && (
        <UsageLine
          label={t("deviceGroupsPage.reportsUsingGroup", { count: reports.count })}
          list={reports}
          href={(id) => `/reports/${id}/edit`}
        />
      )}
      {series && (
        <UsageLine
          label={t("deviceGroupsPage.reportSeriesUsingGroup", { count: series.count })}
          list={series}
          href={(id) => `/reports/series/${id}`}
        />
      )}
      <p className="text-muted-foreground">{t("deviceGroupsPage.reportUsageNextRun")}</p>
    </div>
  );
}
