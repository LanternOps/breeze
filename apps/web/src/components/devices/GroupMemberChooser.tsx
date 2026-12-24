import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FilterConditionGroup } from "@breeze/shared";
import { useDeviceOptions } from "@/hooks/useDeviceOptions";
import { useFilteredDeviceOptions } from "@/hooks/useFilteredDeviceOptions";
import { deviceDisplayLabel, deviceSecondaryHostname } from "@/lib/deviceDisplayLabel";
import { ErrorState, StateRegion } from "../shared/states";
import { formatOsLabel } from "./formatOsLabel";
import "../../lib/i18n";

/** The most `/devices/options` gives in one page. */
const PAGE_SIZE = 100;
const OS_TYPES = ["windows", "macos", "linux"] as const;

/** What the search reads: both names, and the tags (`/devices/options` searches the names only). */
const searchFilter = (value: string): FilterConditionGroup => ({
  operator: "OR",
  conditions: (["hostname", "displayName", "tags"] as const).map((field) => ({ field, operator: "contains" as const, value })),
});

/**
 * Ticks the members of a static group. The devices are read page by page and
 * searched on the server, so every device of the organization can be chosen;
 * the ones already ticked are read by id and listed wherever they stand.
 */
export function GroupMemberChooser({
  selectedIds,
  onChange,
  orgId,
  siteId,
}: {
  selectedIds: string[];
  onChange: (deviceId: string, checked: boolean) => void;
  /** The organization that owns the group. Undefined = the switcher's. */
  orgId?: string;
  /** The site the group belongs to: only its devices are offered. */
  siteId?: string;
}) {
  const { t } = useTranslation("devices");
  const [query, setQuery] = useState("");
  const search = query.trim();
  const filter = useMemo(() => (search ? searchFilter(search) : null), [search]);
  const all = useDeviceOptions({ orgId, siteId, includeIds: selectedIds, limit: PAGE_SIZE });
  const found = useFilteredDeviceOptions({ filter, osTypes: OS_TYPES, orgId, siteId });
  const result = found ?? all;

  const listed = useMemo(
    () => new Set([...all.options, ...(found?.options ?? [])].map((option) => option.id)),
    [all.options, found?.options],
  );
  const settled = all.state === "ready" || all.state === "empty" || all.state === "truncated";
  const unlisted = settled ? selectedIds.filter((id) => !listed.has(id)).length : 0;
  const selected = useMemo(() => new Set(selectedIds), [selectedIds]);
  const busy = result.state === "loading" || result.state === "stale";

  return (
    <StateRegion label={t("deviceGroupsPage.manualDeviceAssignment")} className="mt-3 space-y-2">
      <input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        aria-label={t("deviceGroupsPage.searchDevicesByHostnameOrTag")}
        placeholder={t("deviceGroupsPage.searchDevicesByHostnameOrTag")}
        className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      />
      {result.state === "error" && (
        <ErrorState
          title={t("deviceGroupForm.members.loadFailed")}
          message={result.error?.message}
          onRetry={result.retry}
          size="sm"
          testId="group-member-chooser-error"
        />
      )}
      {unlisted > 0 && (
        <p data-testid="group-member-chooser-unlisted" className="text-xs text-muted-foreground">
          {t("deviceGroupForm.members.unlisted", { count: unlisted })}
        </p>
      )}
      {result.state === "loading" && (
        <p role="status" className="text-xs text-muted-foreground">{t("deviceGroupForm.members.loading")}</p>
      )}
      {result.state === "empty" && (
        <p className="text-xs text-muted-foreground">{t("deviceGroupsPage.noDevicesMatchYourSearch")}</p>
      )}
      {result.options.length > 0 && (
        <div className="max-h-56 space-y-2 overflow-y-auto" aria-busy={busy}>
          {result.options.map((device) => {
            const name = deviceDisplayLabel(device.displayName, device.hostname);
            const details = [
              deviceSecondaryHostname(name, device.hostname),
              device.osType ? formatOsLabel(device.osType, null) : null,
              device.siteName,
            ];
            return (
              <label
                key={device.id}
                className="flex items-center gap-3 rounded-md border bg-background px-3 py-2 text-xs transition hover:bg-muted/40"
              >
                <input
                  type="checkbox"
                  checked={selected.has(device.id)}
                  onChange={(event) => onChange(device.id, event.target.checked)}
                  className="h-4 w-4 rounded border-muted text-primary focus:ring-primary"
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">{name}</p>
                  <p className="text-xs text-muted-foreground">{details.filter(Boolean).join(" · ")}</p>
                </div>
              </label>
            );
          })}
        </div>
      )}
      {result.page?.hasMore && (
        <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
          <span>{t("deviceGroupForm.members.listed", { shown: result.options.length, count: result.page.total })}</span>
          <button
            type="button"
            onClick={() => void result.loadMore()}
            className="rounded-md border px-3 py-1.5 font-medium text-foreground transition hover:bg-muted"
          >
            {t("deviceGroupForm.members.loadMore")}
          </button>
        </div>
      )}
    </StateRegion>
  );
}
