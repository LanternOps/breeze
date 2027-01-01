import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import DeviceDrawer from "./DeviceDrawer";
import {
  closeDrawerHash,
  inventoryHashAcrossOrgSwitch,
  readDrawerHash,
  readSiteHash,
  versionDevicesHash,
  withoutSiteHash,
  writeDrawerHash,
} from "./softwareDeviceList";
import SiteScopeChip from "../shared/SiteScopeChip";
import { EmptyState } from "../shared/EmptyState";
import { ObjectList } from "../shared/list";
import { useListFocus } from "../shared/list/useListFocus";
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
import { titleRowId, type PolicyPrefill, type SoftwareTitleQuery, type SoftwareTitleRow } from "./titles/types";
import { TitleFilterBar } from "./titles/TitleFilterBar";
import { preflightSoftwareTitleTargets } from "./titles/targets";
import { TitleRemovalNotice, TitleRemovalSiteContext, TitleRowsCurrentContext, useTitleRemovalPolling } from "./removal/TitleRemovalStatus";
import type { ActionTargets, ObjectAction } from "../shared/list/types";
import type { SettledRows } from "../shared/list/useListSelection";
import { useSiteLimited } from "./titles/useSiteLimited";

// The site key in `#inventory&site=<id>` (#14521), resolved before any read.
const SITE_FROM_HASH: SiteFromHashOptions = {
  parse: readSiteHash,
  withoutSite: withoutSiteHash,
  keepAcrossOrgSwitch: inventoryHashAcrossOrgSwitch,
  keepWithoutSite: true,
};

type DrawerState = {
  softwareName: string;
  vendor: string | null;
} | null;

type SoftwareInventoryProps = {
  onSwitchToPolicies?: (prefill?: PolicyPrefill) => void;
  /** The organization a site in the hash belongs to, once it is read; null for a site that cannot be read. */
  onSiteRead?: (siteId: string, orgId: string | null) => void;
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
  onSiteRead,
}: SoftwareInventoryProps = {}) {
  const { t, i18n } = useTranslation("policies");
  // A site in the hash holds every read until it resolves under its own
  // organization; an unreadable site shows the chip's state and no rows.
  const siteFromHash = useSiteFromHash(SITE_FROM_HASH);
  const { canRead, siteId } = siteFromHash;
  const siteScope = siteFromHash.scope;
  useEffect(() => {
    if (siteScope.status === "resolved" || siteScope.status === "mismatch") onSiteRead?.(siteScope.siteId, siteScope.site.orgId);
    else if (siteScope.status === "forbidden" || siteScope.status === "notFound") onSiteRead?.(siteScope.siteId, null);
  }, [onSiteRead, siteScope]);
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
    (next: DrawerState, version?: string) => {
      setDrawerState(next);
      if (typeof window === "undefined") return;
      if (next) {
        const app = { name: next.softwareName, vendor: next.vendor };
        window.location.hash = version === undefined
          ? writeDrawerHash(window.location.hash, app)
          : versionDevicesHash(window.location.hash, app, version);
      } else {
        replaceUrl(
          `${window.location.pathname}${window.location.search}${closeDrawerHash(window.location.hash)}`,
        );
      }
    },
    [setDrawerState],
  );
  const openDrawer = useCallback(
    (row: SoftwareTitleRow, version?: string) => setDrawer({ softwareName: row.name, vendor: row.vendor }, version),
    [setDrawer],
  );

  // A change reloads the list by mounting it again: its page, sort and search
  // are in the hash, so it comes back on the same view with fresh rows.
  const [reloadKey, setReloadKey] = useState(0);
  // Here and not in the list alone, which goes with its key.
  const focusRoot = useRef<HTMLDivElement>(null);
  useListFocus(focusRoot, t("software.softwareInventory.tableLabel"));
  const refresh = useCallback(() => setReloadKey((n) => n + 1), []);

  // After Approve, Deny or Clear: what was changed is unticked and the rows and
  // their status lines are read again in place. Ticks made meanwhile stay.
  const [settledRows, setSettledRows] = useState<SettledRows<SoftwareTitleQuery> | null>(null);
  const writes = useRef(0);
  // The change that the rows on screen, or an error in their place, are known to follow.
  const readAfter = useRef(0);
  const place = `${orgId ?? ""}|${siteId ?? ""}`;
  const placeShown = useRef(place);
  placeShown.current = place;
  const written = useCallback((done: SettledRows<SoftwareTitleQuery>) => {
    // An answer for another organization or site: its titles can have the names of these.
    if (placeShown.current !== place) return;
    writes.current += 1;
    setSettledRows(done);
    setRefreshToken((n) => n + 1);
  }, [place]);

  // A removal under way changes the rows too (fewer devices): read in place, so ticks and scroll stay.
  const [refreshToken, setRefreshToken] = useState(0);
  useTitleRemovalPolling(() => setRefreshToken((n) => n + 1));

  const openPolicies = useCallback(
    (prefill: PolicyPrefill) => {
      if (onSwitchToPolicies) {
        onSwitchToPolicies(prefill);
        return;
      }
      // Without the page around it: an address carries one title.
      const [title] = prefill.titles;
      if (!title) return;
      const params = new URLSearchParams({ prefill: "1", name: title.name });
      if (title.vendor) params.set("vendor", title.vendor);
      if (prefill.mode) params.set("mode", prefill.mode);
      void navigateTo(`/software-policies?${params}`);
    },
    [onSwitchToPolicies],
  );

  const siteLimited = useSiteLimited(orgId, siteId ?? null);
  const actionContext = useMemo<SoftwareTitleActionContext>(
    () => ({ scope, orgId, siteId: siteId ?? null, refresh, written, openPolicies }),
    [scope, orgId, siteId, refresh, written, openPolicies],
  );
  // Each provider is a hook; the registry is a module constant, so they are
  // called in the same order on every render.
  const provided: ReturnType<(typeof SOFTWARE_TITLE_ACTION_PROVIDERS)[number]>[] = [];
  for (const provider of SOFTWARE_TITLE_ACTION_PROVIDERS) provided.push(provider(actionContext));

  // Rows of an earlier filter or search stay on screen until the new ones are there: nothing acts on them meanwhile.
  const [rowsCurrent, setRowsCurrent] = useState(false);
  const staleReason = rowsCurrent ? undefined : t("inventoryFilters.rowsLoading");

  // The rows the list has drawn, by row id, so a bulk action gets only the
  // ticked titles it applies to (the bar counts the others as skipped). A
  // ticked row stays ticked across pages, so rows are kept until a load for
  // another organization or site (which also clears the selection) starts over.
  const seenRows = useRef<{ key: string; rows: Map<string, SoftwareTitleRow> }>({ key: "", rows: new Map() });
  const actions: ObjectAction<SoftwareTitleRow, SoftwareTitleQuery>[] = provided
    .flatMap((p) => p.actions)
    .map((provided) => {
      const action = { ...provided, blockedReason: provided.blockedReason ?? staleReason };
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
    () => softwareTitleColumns({
      onOpen: openDrawer,
      // Mounted again after a change, so that each line reads its title again.
      statusLines: SOFTWARE_TITLE_STATUS_LINES.map((line) => (row: SoftwareTitleRow) => {
        const drawn = line(row);
        return drawn === null ? null : <Fragment key={writes.current}>{drawn}</Fragment>;
      }),
    }),
    // The labels are read when the columns are built: a language change rebuilds them.
    [openDrawer, i18n.language, settledRows],
  );
  const source = useMemo(() => {
    const base = createSoftwareTitleSource({ orgId, siteId: siteId ?? null });
    const key = JSON.stringify([orgId, siteId ?? null]);
    return {
      ...base,
      async load(q: SoftwareTitleQuery, signal: AbortSignal) {
        let page: Awaited<ReturnType<typeof base.load>>;
        let seen: number;
        // A change that landed during the read may be missing from its answer.
        do {
          seen = writes.current;
          try {
            page = await base.load(q, signal);
          } catch (err) {
            // A quiet re-read would keep the rows from before the change without a word:
            // the list is mounted again, which reads once more and says when it cannot.
            if (!signal.aborted && readAfter.current !== seen) {
              readAfter.current = seen;
              refresh();
            }
            throw err;
          }
        } while (seen !== writes.current && !signal.aborted);
        if (!signal.aborted) readAfter.current = seen;
        // An older answer: the list drops it, and it says nothing about the titles.
        if (signal.aborted) return page;
        if (seenRows.current.key !== key) seenRows.current = { key, rows: new Map() };
        for (const row of page.rows) seenRows.current.rows.set(titleRowId(row), row);
        return page;
      },
    };
  }, [orgId, siteId, refresh]);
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
  if (!canRead) return <div ref={focusRoot} className="space-y-6">{chip}</div>;
  return (
    <div ref={focusRoot} className="space-y-6">
      {chip}
      {/* The status line under each title counts the site in view (#14786). */}
      <TitleRemovalSiteContext.Provider value={siteId ?? null}>
      <TitleRowsCurrentContext.Provider value={rowsCurrent}>
      <TitleRemovalNotice />
      {siteLimited && (
        <p className="text-sm text-muted-foreground" data-testid="software-titles-site-limited">
          {t("software.softwareInventory.siteLimited")}
        </p>
      )}
      <ObjectList<SoftwareTitleRow, SoftwareTitleQuery>
        key={reloadKey}
        refreshToken={refreshToken}
        settledRows={settledRows}
        listId="software-titles"
        label={t("software.softwareInventory.tableLabel")}
        object={t('common:stateParts.objects.applications')}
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
        toolbar={(api) => <TitleFilterBar api={api} onRowsCurrent={setRowsCurrent} />}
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
      </TitleRowsCurrentContext.Provider>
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
