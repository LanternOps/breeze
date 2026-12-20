import { Fragment, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { ENABLE_ENDPOINT_MESSAGING } from "@/lib/featureFlags";
import { usePermissions } from "@/lib/permissions";
import type { Device } from "./deviceTypes";
import { actionGateHint } from "./bulkActionGating";
import { buildDeviceActions, DEVICE_MENU_HANDLERS, deviceMenuEntries, deviceMenuFacts } from "./list/deviceActions";
import { StartChatMenuItem, startChatDeviceFrom, useCanStartChat, type useStartChat } from "./startChat/useStartChat";

type Props = {
  device: Device;
  onAction?: (action: string, device: Device) => void;
  onClose: () => void;
  startChat: ReturnType<typeof useStartChat>;
  /** The host's menu button: Start chat focuses it first, so the dialog hands focus back to it on close. */
  triggerRef?: RefObject<HTMLButtonElement | null>;
};

export function DeviceActionMenuItems({ device, onAction, onClose, startChat, triggerRef }: Props) {
  const { t } = useTranslation("devices");
  const { can } = usePermissions();
  const canStartChat = useCanStartChat();
  const actions = buildDeviceActions({ t, can, handlers: DEVICE_MENU_HANDLERS, messagingEnabled: ENABLE_ENDPOINT_MESSAGING });
  const entries = deviceMenuEntries(actions, deviceMenuFacts(device), "row");
  const hint = actionGateHint(device.status, t);
  const gateHintId = `device-${device.id}-action-gate-hint`;

  return (
    <>
      {entries.map((entry, index) => {
        const { id, icon: Icon, label, disabledReason, tone } = entry;
        if (id === "start-chat") {
          return canStartChat && (
            <StartChatMenuItem
              key={id}
              entry={entry}
              onSelect={() => {
                triggerRef?.current?.focus();
                onClose();
                startChat.open(startChatDeviceFrom(device));
              }}
            />
          );
        }
        const action = id === "maintenance-on" || id === "maintenance-off" ? "maintenance" : id;
        const testId = id === "move-site" ? "device-row-move-site"
          : `device-${device.id}-action-${id === "decommission" ? "remove" : action}`;
        const color = tone === "destructive" ? "text-destructive hover:bg-destructive/10"
          : tone === "success" ? "text-success hover:bg-success/10" : "hover:bg-muted";
        return (
          <Fragment key={id}>
            {entry.group === "removal" && entries[index - 1]?.group === "standard" && <hr className="my-1" />}
            <button
              type="button"
              data-device-action={id}
              data-testid={testId}
              disabled={!!disabledReason}
              title={disabledReason}
              aria-describedby={disabledReason ? gateHintId : undefined}
              onClick={(event) => {
                event.stopPropagation();
                onAction?.(action, device);
                onClose();
              }}
              className={`flex w-full items-center gap-2 px-4 py-2 text-left text-sm disabled:cursor-not-allowed disabled:opacity-50 ${color}`}
            >
              <Icon className="h-4 w-4" />
              {label}
            </button>
          </Fragment>
        );
      })}
      {hint && (
        <>
          <hr className="my-1" />
          <p id={gateHintId} data-testid={gateHintId} className="px-4 py-2 text-xs text-muted-foreground">
            {hint}
          </p>
        </>
      )}
    </>
  );
}
