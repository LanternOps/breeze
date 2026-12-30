import type { ActionMenuItem } from "../shared/ActionMenu";
import type { DeviceMenuEntry, DeviceRegistryActionId } from "./list/deviceActions";

/** The commands of the header's Power menu; on a phone they are in More actions. */
export const POWER_IDS: readonly DeviceRegistryActionId[] = ["reboot", "reboot-safe-mode", "force-reboot", "shutdown"];

/**
 * Order of More actions. An action the registry adds later and that is not
 * named here goes after these, so it is never lost from the page (#14030).
 * Destructive ones always come last, after a separator.
 */
const MORE_ORDER: readonly DeviceRegistryActionId[] = [
  "isolation", "run-script", "start-chat", "send-message", "lock", "connect-desktop", "remote-tools", "refresh-inventory",
  "reboot", "reboot-safe-mode", "vendor-updates", "deploy-software", "install-homebrew", "clear-sessions",
  "restart-agent", "move-org", "edit-details", "move-site", "add-to-group", "maintenance-on", "maintenance-off",
];
const DESTRUCTIVE_ORDER: readonly DeviceRegistryActionId[] = ["force-reboot", "shutdown", "decommission", "permanent-delete"];

const TEST_IDS: Partial<Record<DeviceRegistryActionId, string>> = {
  "start-chat": "device-action-start-chat",
  "force-reboot": "device-power-action-force-reboot",
  "vendor-updates": "device-action-run-vendor-updates",
  "install-homebrew": "device-install-homebrew",
  "restart-agent": "device-action-restart-agent",
  "move-org": "device-action-move-org",
  decommission: "device-action-remove",
  restore: "device-action-restore",
  "permanent-delete": "device-action-permanent-delete",
};

/** What the page knows better than the registry: the words and state of a live control. */
export type MenuItemOverride = Pick<ActionMenuItem, "label" | "hint" | "onSelect"> & {
  reason?: string;
  testId?: string;
  /** Items that belong to this one and stand right after it. */
  more?: ActionMenuItem[];
};

/**
 * The registry's entries as items of the shared menu: a disabled one says why
 * under its label, an enabled one what it does.
 */
export function deviceMenuItems(
  entries: readonly DeviceMenuEntry[],
  onSelect: (id: DeviceRegistryActionId) => void,
  overrides: Partial<Record<DeviceRegistryActionId, MenuItemOverride>> = {},
): ActionMenuItem[] {
  const rank = ({ id, tone }: DeviceMenuEntry) => {
    const order = tone === "destructive" ? DESTRUCTIVE_ORDER : MORE_ORDER;
    const at = order.indexOf(id);
    return (tone === "destructive" ? 100 : 0) + (at < 0 ? order.length : at);
  };
  const sorted = [...entries].sort((a, b) => rank(a) - rank(b));
  return sorted.flatMap((entry, index): ActionMenuItem[] => {
    const own = overrides[entry.id];
    const reason = own ? own.reason : entry.disabledReason;
    const destructive = entry.tone === "destructive";
    return [{
      id: entry.id,
      label: own?.label ?? entry.label,
      description: reason,
      hint: reason ? undefined : own ? own.hint : entry.hint,
      disabled: reason !== undefined,
      tone: destructive ? "destructive" : "default",
      separatorBefore: destructive && index > 0 && sorted[index - 1]!.tone !== "destructive",
      testId: own?.testId ?? TEST_IDS[entry.id],
      dataAttributes: { "data-device-action": entry.id },
      onSelect: own?.onSelect ?? (() => onSelect(entry.id)),
    }, ...(own?.more ?? [])];
  });
}
