import { Fragment, useCallback, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import DeviceDrawer from "./DeviceDrawer";
import {
  closeDrawerHash,
  inventorySiteHash,
  readDrawerHash,
  readSiteHash,
  withoutSiteHash,
  writeDrawerHash,
} from "./softwareDeviceList";
import SiteScopeChip from "../shared/SiteScopeChip";
import { EmptyState } from "../shared/EmptyState";
import { ObjectList } from "../shared/list";
import {
  useSiteFromHash,
  type SiteFromHashOptions,
} from "@/hooks/useSiteFromHash";
import { useOrgScope } from "@/hooks/useOrgScope";
import { replaceUrl } from "@/lib/replaceUrl";
import { useHashState } from "@/lib/useHashState";
import { navigateTo } from "@/lib/navigation";
import { useTranslation } from "react-i18next";
import {
  SOFTWARE_TITLE_ACTION_PROVIDERS,
  SOFTWARE_TITLE_STATUS_LINES,
  type SoftwareTitleActionContext,
} from "./titles/registry";
import { SOFTWARE_TITLE_DEFAULT_COLUMNS, softwareTitleColumns } from "./titles/columns";
import { createSoftwareTitleSource, DEFAULT_SOFTWARE_TITLE_SORT } from "./titles/source";
import { titleRowId, type SoftwareTitleQuery, type SoftwareTitleRow } from "./titles/types";
import { StatusFilter } from "./titles/StatusFilter";
import { preflightSoftwareTitleTargets } from "./titles/targets";
import { TitleRemovalNotice, TitleRemovalSiteContext, useTitleRemovalPolling } from "./removal/TitleRemovalStatus";
import type { ActionTargets, ObjectAction } from "../shared/list/types";

// The site key in `#inventory&site=<id>` (#14521), resolved before any read.
const SITE_FROM_HASH: SiteFromHashOptions = {
  parse: readSiteHash,
  withoutSite: withoutSiteHash,
  keepAcrossOrgSwitch: (hash) => {
    const site = readSiteHash(hash);
    return site ? inventorySiteHash(site) : null;
  },
};

type DrawerState = {
  softwareName: string;
  vendor: string | null;
} | null;

type SoftwareInventoryProps = {
  onSwitchToPolicies?: (prefill?: {
    name: string;
    vendor?: string;
    mode?: string;
  }) => void;
};

const titleLabel = (row: SoftwareTitleRow) => row.name;

/**
 * Software titles across the organization's devices, on the shared list
 * (#7947 W2). Row actions and the lines under the policy badge come from the
 * title registry (`titles/registry.ts`), so another feature adds its own
 * without editing this page.
 */
export default function SoftwareInventory({
  onSwitchToPolicies,
}: SoftwareInventoryProps = {}) {
  const { t, i18n } = useTranslation("policies");
  // A site in the hash holds every read until it resolves under its own
  // organization; an unreadable site shows the chip's state and no rows.
  const siteFromHash = useSiteFromHash(SITE_FROM_HASH);
  const { canRead, siteId } = siteFromHash;
  const orgScope = useOrgScope();
  const scope: "all" | "org" = orgScope.scope === "org" ? "org" : "all";
  const orgId = orgScope.scope === "org" ? orgScope.orgId : null;

  // The open drawer lives in the hash (`#inventory&app=<name>&vendor=<vendor>`),
  // so it survives a reload and can be linked.
  const [drawer, setDrawerState] = useHashState<DrawerState>(null, (hash) => {
    const open = readDrawerHash(hash);
    return open ? { softwareName: open.name, vendor: open.vendor } : null;
  });
  const setDrawer = useCallback(
    (next: DrawerState) => {
      setDrawerState(next);
      if (typeof window === "undefined") return;
      if (next) {
        window.location.hash = writeDrawerHash(window.location.hash, {
          name: next.softwareName,
          vendor: next.vendor,
        });
      } else {
        replaceUrl(
          `${window.location.pathname}${window.location.search}${closeDrawerHash(window.location.hash)}`,
        );
      }
    },
    [setDrawerState],
  );
  const openDrawer = useCallback(
    (row: SoftwareTitleRow) => setDrawer({ softwareName: row.name, vendor: row.vendor }),
    [setDrawer],
  );

  // A change reloads the list by mounting it again: its page, sort and search
  // are in the hash, so it comes back on the same view with fresh rows.
  const [reloadKey, setReloadKey] = useState(0);
  const refresh = useCallback(() => setReloadKey((n) => n + 1), []);

  // A removal under way changes the rows too (fewer devices): read in place, so ticks and scroll stay.
  const [refreshToken, setRefreshToken] = useState(0);
  useTitleRemovalPolling(() => setRefreshToken((n) => n + 1));

  const openPolicies = useCallback(
    (prefill: { name: string; vendor?: string; mode?: string }) => {
      if (onSwitchToPolicies) {
        onSwitchToPolicies(prefill);
        return;
      }
      const params = new URLSearchParams({ prefill: "1", name: prefill.name });
      if (prefill.vendor) params.set("vendor", prefill.vendor);
      if (prefill.mode) params.set("mode", prefill.mode);
      void navigateTo(`/software-policies?${params}`);
    },
    [onSwitchToPolicies],
  );

  const actionContext = useMemo<SoftwareTitleActionContext>(
    () => ({ scope, orgId, siteId: siteId ?? null, refresh, openPolicies }),
    [scope, orgId, siteId, refresh, openPolicies],
  );
  // Each provider is a hook; the registry is a module constant, so they are
  // called in the same order on every render.
  const provided: ReturnType<(typeof SOFTWARE_TITLE_ACTION_PROVIDERS)[number]>[] = [];
  for (const provider of SOFTWARE_TITLE_ACTION_PROVIDERS) provided.push(provider(actionContext));

  // The rows the list has drawn, by row id, so a bulk action gets only the
  // ticked titles it applies to (the bar counts the others as skipped). A
  // ticked row stays ticked across pages, so rows are kept until a load for
  // another organization or site (which also clears the selection) starts over.
  const seenRows = useRef<{ key: string; rows: Map<string, SoftwareTitleRow> }>({ key: "", rows: new Map() });
  const actions: ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>[] = provided
    .flatMap((p) => p.actions)
    .map((action) => {
      if (!action.surfaces.includes("bulk")) return action;
      const run = (targets: ActionTargets<SoftwareTitleQuery>) => {
        if (targets.mode !== "ids") return action.run(targets);
        const ids = targets.ids.filter((id) => {
          const row = seenRows.current.rows.get(id);
          return !row || action.appliesTo(row) === true;
        });
        return ids.length === 0 ? Promise.resolve() : action.run({ ...targets, ids });
      };
      return { ...action, run };
    });

  const columns = useMemo(
    () => softwareTitleColumns({ onOpen: openDrawer, statusLines: SOFTWARE_TITLE_STATUS_LINES }),
    // The labels are read when the columns are built: a language change rebuilds them.
    [openDrawer, i18n.language],
  );
  const source = useMemo(() => {
    const base = createSoftwareTitleSource({ orgId, siteId: siteId ?? null });
    const key = JSON.stringify([orgId, siteId ?? null]);
    return {
      ...base,
      async load(q: SoftwareTitleQuery, signal: AbortSignal) {
        const page = await base.load(q, signal);
        if (seenRows.current.key !== key) seenRows.current = { key, rows: new Map() };
        for (const row of page.rows) seenRows.current.rows.set(titleRowId(row), row);
        return page;
      },
    };
  }, [orgId, siteId]);
  const onMatchingPreflight = useCallback(
    (list: ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>[], query: SoftwareTitleQuery, excluded: string[]) =>
      preflightSoftwareTitleTargets(query, excluded, list.map((a) => a.id)),
    [],
  );

  const chip = (
    <SiteScopeChip
      scope={siteFromHash.scope}
      onRemove={siteFromHash.remove}
      onRetry={siteFromHash.retry}
    />
  );
  if (!canRead) return <div className="space-y-6">{chip}</div>;
  return (
    <div className="space-y-6">
      {chip}
      {/* The status line under each title counts the site in view (#14786). */}
      <TitleRemovalSiteContext.Provider value={siteId ?? null}>
      <TitleRemovalNotice />
      <ObjectList<SoftwareTitleRow, SoftwareTitleQuery>
        key={reloadKey}
        refreshToken={refreshToken}
        listId="software-titles"
        label={t("software.softwareInventory.tableLabel")}
        columns={columns}
        defaultColumns={SOFTWARE_TITLE_DEFAULT_COLUMNS}
        source={source}
        getRowId={titleRowId}
        getRowLabel={titleLabel}
        actions={actions}
        rowSelection={actions.some((action) => action.surfaces.includes("bulk"))}
        onMatchingPreflight={onMatchingPreflight}
        defaultSort={DEFAULT_SOFTWARE_TITLE_SORT}
        sourceKey={JSON.stringify([orgId, siteId ?? null])}
        toolbar={(api) => (
          <>
          <div className="relative w-full max-w-md">
            <Search
              className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              type="search"
              aria-label={t("software.softwareInventory.filterByName")}
              placeholder={t("software.softwareInventory.filterByName")}
              value={api.search}
              onChange={(e) => api.setSearch(e.target.value)}
              className="h-10 w-full rounded-md border bg-background pl-10 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              data-testid="software-titles-search"
            />
          </div>
          <StatusFilter api={api} />
          </>
        )}
        states={{
          empty: (
            <EmptyState
              title={t("software.softwareInventory.noSoftwareDataCollectedYet")}
              description={t(
                "software.softwareInventory.softwareInventoryIsCollectedAutomaticallyFromEnrolled",
              )}
              testId="software-titles-empty"
            />
          ),
        }}
        testId="software-titles"
      />
      </TitleRemovalSiteContext.Provider>
      {provided.map((p, i) =>
        p.element ? <Fragment key={i}>{p.element}</Fragment> : null,
      )}

      {drawer && (
        <DeviceDrawer
          softwareName={drawer.softwareName}
          vendor={drawer.vendor}
          siteId={siteId}
          onClose={() => setDrawer(null)}
        />
      )}
    </div>
  );
}
