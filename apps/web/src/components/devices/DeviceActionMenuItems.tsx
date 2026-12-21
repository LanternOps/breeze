import { MoreVertical } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ENABLE_ENDPOINT_MESSAGING } from "@/lib/featureFlags";
import { usePermissions } from "@/lib/permissions";
import { ActionMenu, type ActionMenuItem } from "../shared/ActionMenu";
import type { Device } from "./deviceTypes";
import { buildDeviceActions, DEVICE_MENU_HANDLERS, deviceMenuEntries, deviceMenuFacts } from "./list/deviceActions";
import { startChatDeviceFrom, useCanStartChat, type useStartChat } from "./startChat/useStartChat";

type Props = {
  device: Device;
  onAction?: (action: string, device: Device) => void;
  startChat: ReturnType<typeof useStartChat>;
};

const TRIGGER =
  "flex h-8 w-8 items-center justify-center rounded-md opacity-40 transition hover:bg-muted hover:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring aria-expanded:opacity-100";

/**
 * The grid card's ⋮ menu: the registry's row actions for this device, drawn by
 * the same `ActionMenu` as the Devices table row menu (menu roles, arrow keys,
 * no wrapping), and named the same way, by display name (#14316). An action
 * that does not apply stays in the menu, disabled, with its reason under it.
 */
export function DeviceActionMenuItems({ device, onAction, startChat }: Props) {
  const { t } = useTranslation("devices");
  const { can } = usePermissions();
  const canStartChat = useCanStartChat();
  const actions = buildDeviceActions({ t, can, handlers: DEVICE_MENU_HANDLERS, messagingEnabled: ENABLE_ENDPOINT_MESSAGING });
  const entries = deviceMenuEntries(actions, deviceMenuFacts(device), "row");

  const items: ActionMenuItem[] = [];
  entries.forEach((entry, index) => {
    const { id, label, disabledReason, tone } = entry;
    const separatorBefore = entry.group === "removal" && entries[index - 1]?.group === "standard";
    if (id === "start-chat") {
      if (canStartChat) {
        items.push({
          id,
          label,
          separatorBefore,
          testId: "device-action-start-chat",
          dataAttributes: { "data-device-action": id },
          onSelect: () => startChat.open(startChatDeviceFrom(device)),
        });
      }
      return;
    }
    const action = id === "maintenance-on" || id === "maintenance-off" ? "maintenance" : id;
    items.push({
      id,
      label,
      description: disabledReason,
      disabled: !!disabledReason,
      tone: tone === "destructive" ? "destructive" : "default",
      separatorBefore,
      testId: id === "move-site" ? "device-row-move-site"
        : `device-${device.id}-action-${id === "decommission" ? "remove" : action}`,
      dataAttributes: { "data-device-action": id },
      onSelect: () => onAction?.(action, device),
    });
  });

  return (
    // The card opens the device on click; a click on the menu (React events
    // bubble out of its portal) must not.
    <div onClick={(event) => event.stopPropagation()}>
      <ActionMenu
        label={t("common:list.row.menuLabel", { name: device.displayName || device.hostname })}
        items={items}
        testId={`device-${device.id}-actions-menu`}
        triggerClassName={TRIGGER}
        trigger={<MoreVertical className="h-4 w-4" aria-hidden="true" />}
      />
    </div>
  );
}
