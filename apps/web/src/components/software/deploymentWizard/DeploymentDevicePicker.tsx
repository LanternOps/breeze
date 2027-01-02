import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { DEVICE_BULK_ACTIONS, type FilterConditionGroup } from "@breeze/shared";
import { ENABLE_ENDPOINT_MESSAGING } from "@/lib/featureFlags";
import { parseHashGrammar, writeHashKeys } from "@/lib/hashParams";
import { formatNumber } from "@/lib/i18n/format";
import type { DeviceListContext } from "../../../lib/deviceList/deviceListClient";
import type { DeviceRow } from "../../../lib/deviceList/types";
import { DeviceListView } from "../../devices/list/DeviceListView";
import type { DeviceAction } from "../../devices/list/deviceActions";
import { resolveMatchingTargets } from "../../devices/list/deviceListTargets";
import type { ListToolbarSelection } from "../../shared/list/ObjectList";
import { showToast } from "../../shared/Toast";

const HASH_PREFIX = "deployTo";
const LIST_KEYS = ["filters", "group", "q", "sort", "page", "size", "class"].map((key) => `${HASH_PREFIX}.${key}`);

/** The hash without the list's keys: they go with the wizard when it closes. */
export function withoutPickerHash(hash: string): string {
  return writeHashKeys(hash, Object.fromEntries(LIST_KEYS.map((key) => [key, null])), []);
}

/** What the list is filtered to, as the address has it: at once, while the list still shows its former rows. */
function filterInAddress(): string {
  const { params } = parseHashGrammar(window.location.hash.replace(/^#/, ""), []);
  return JSON.stringify(["filters", "group", "q", "class"].map((key) => params[`${HASH_PREFIX}.${key}`] ?? null));
}

const COLUMNS = ["hostname", "status", "os", "site", "lastSeen"] as const;
// The agent of a quarantined device is refused until it is approved (#14388),
// and a removed device has none. A filter on "Removed" finds nothing here.
const CAN_RECEIVE: FilterConditionGroup = {
  operator: "AND",
  conditions: [
    { field: "status", operator: "notEquals", value: "quarantined" },
    { field: "status", operator: "notEquals", value: "decommissioned" },
  ],
};
const LIMITS = DEVICE_BULK_ACTIONS["deploy-software"];

/** The ticked devices that are not in the deployment; what "all matching" stands for is not known here. */
export function ticksNotAdded(ticked: ListToolbarSelection | null, chosen: ReadonlySet<string>): number {
  if (!ticked) return 0;
  if (ticked.mode === "matching") return Math.max(0, ticked.total - ticked.excluded.length);
  return ticked.rowIds.filter((rowId) => !chosen.has(rowId.slice(rowId.indexOf(":") + 1))).length;
}

export const TICKS_NOT_ADDED_ID = "deployment-ticks-not-added";

/** Why Next did not go on. It stands in the bar of Next, which is described by it. */
export function TicksNotAdded({ ticked, count }: { ticked: ListToolbarSelection | null; count: number }) {
  const { t } = useTranslation(["policies", "common"]);
  return (
    <p
      id={TICKS_NOT_ADDED_ID}
      role="alert"
      data-testid="deployment-ticks-not-added"
      className="w-full rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
    >
      {/* Too many: "Add to deployment" is off, so the advice is its reason, not to press it. */}
      {count > LIMITS.maxTargets
        ? t("common:list.bulk.overCap", {
            action: t("software.deploymentWizard.addToDeployment"),
            max: formatNumber(LIMITS.maxTargets),
            eligible: formatNumber(count),
          })
        : ticked?.mode === "matching"
          ? t("software.deploymentWizard.allMatchingNotAdded")
          : t("software.deploymentWizard.ticksNotAdded", { count })}
    </p>
  );
}

/**
 * The shared device list as the wizard's picker. The list drops its ticks when
 * its filter changes, so ticked devices are added to the deployment and stay in
 * it while the next ones are looked for.
 */
export function DeploymentDevicePicker({ orgId, chosen, onAdd, onRemove, onTicked }: {
  orgId: string | null;
  chosen: ReadonlySet<string>;
  onAdd: (deviceIds: string[]) => void;
  onRemove: (deviceIds: string[]) => void;
  /** What is ticked now, so that Next does not leave it behind without a word. */
  onTicked: (selection: ListToolbarSelection | null) => void;
}) {
  const { t } = useTranslation(["policies", "devices", "common"]);
  const context = useMemo<DeviceListContext>(() => (orgId ? { scope: "org", orgId } : { scope: "all" }), [orgId]);
  const preset = useMemo(
    // No link to Devices: it would leave the wizard.
    () => ({ filter: CAN_RECEIVE, label: t("software.deploymentWizard.canReceive"), openInDevicesFilter: null }),
    [t],
  );
  // The list is read again: the ticks that were added go with that.
  const [round, setRound] = useState(0);
  const callbacks = useRef({ onAdd, onRemove });
  callbacks.current = { onAdd, onRemove };
  // The answer to "all matching" counts only for the list, the selection and the
  // chosen devices it was asked for; the filter is compared when it comes.
  const asked = useRef(0);
  useEffect(() => () => { asked.current += 1; }, [orgId, chosen]);
  const tickedKey = useRef("");
  const reportTicked = useCallback((selection: ListToolbarSelection | null) => {
    // Without the total: a list that is read again has the same selection.
    const key = selection?.mode === "matching" ? `all but ${selection.excluded.join()}` : (selection?.rowIds.join() ?? "");
    if (key !== tickedKey.current) asked.current += 1;
    tickedKey.current = key;
    onTicked(selection);
  }, [onTicked]);

  const seenRows = useRef(new Map<string, DeviceRow>());
  const onRowsLoaded = useCallback((rows: DeviceRow[]) => {
    for (const row of rows) seenRows.current.set(row.rowId, row);
  }, []);

  const pageActions = useMemo<DeviceAction[]>(() => {
    const isChosen = (row: DeviceRow) => chosen.has(row.id);
    const idsOf = (rowIds: string[]) => rowIds.flatMap((rowId) => seenRows.current.get(rowId)?.id ?? []);
    const addLabel = t("software.deploymentWizard.addToDeployment");
    return [
      {
        id: "deployment-add-row",
        label: t("software.deploymentWizard.addDevice"),
        appliesTo: () => true,
        visibleFor: (row) => !isChosen(row),
        primary: true,
        surfaces: ["row"],
        run: async (targets) => {
          if (targets.mode === "ids") callbacks.current.onAdd(idsOf(targets.ids));
        },
      },
      {
        id: "deployment-remove-row",
        label: t("software.deploymentWizard.removeDevice"),
        appliesTo: () => true,
        visibleFor: isChosen,
        primary: true,
        surfaces: ["row"],
        run: async (targets) => {
          if (targets.mode === "ids") callbacks.current.onRemove(idsOf(targets.ids));
        },
      },
      {
        id: "deployment-add",
        label: addLabel,
        appliesTo: (row) => (isChosen(row) ? { reason: t("software.deploymentWizard.alreadyAdded") } : true),
        explainIneligible: true,
        maxTargets: LIMITS.maxTargets,
        surfaces: ["bulk"],
        run: async (targets) => {
          let ids: string[];
          if (targets.mode === "ids") ids = idsOf(targets.ids);
          else {
            const mine = ++asked.current;
            const filter = filterInAddress();
            const outdated = () => mine !== asked.current || filter !== filterInAddress();
            try {
              const answer = await resolveMatchingTargets(targets.query, targets.excluded, "deploy-software");
              if (outdated()) return;
              if (answer.overCap) {
                showToast({
                  type: "error",
                  message: t("common:list.bulk.overCap", {
                    action: addLabel,
                    max: formatNumber(LIMITS.maxTargets),
                    eligible: formatNumber(answer.eligibleCount),
                  }),
                });
                return;
              }
              if (answer.eligibleIds.length === 0) {
                showToast({ type: "error", message: t("common:list.bulk.noneEligible", { action: addLabel }) });
                return;
              }
              const skipped = Object.values(answer.skipped).reduce((sum, n) => sum + (n ?? 0), 0);
              if (skipped > 0) {
                showToast({
                  type: "warning",
                  message: t("common:list.bulkResult.skipped", { count: skipped, formatted: formatNumber(skipped) }),
                });
              }
              ids = answer.eligibleIds;
            } catch (err) {
              if (outdated()) return;
              showToast({ type: "error", message: err instanceof Error ? err.message : t("common:list.actionFailed") });
              return;
            }
          }
          callbacks.current.onAdd(ids);
          setRound((n) => n + 1);
        },
      },
    ];
  }, [chosen, t]);

  return (
    <DeviceListView
      listId="software.deployment-targets"
      hashPrefix={HASH_PREFIX}
      context={context}
      agentOnly
      preset={preset}
      defaultColumns={COLUMNS}
      handlers={{}}
      pageActions={pageActions}
      onRowsLoaded={onRowsLoaded}
      onSelectionChange={reportTicked}
      refreshKey={round}
      messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
      testId="deployment-devices"
    />
  );
}
