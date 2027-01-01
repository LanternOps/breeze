import { useState } from "react";
import { useTranslation } from "react-i18next";
import { IncidentDeviceLink } from "../incidents/IncidentDeviceLink";
import { useDeviceNames } from "../incidents/useDeviceNames";

/**
 * How many devices the design gives a role, opening to exactly those devices.
 * The Devices list cannot be filtered to a set of devices, so they are named
 * here; their names are read when the list is opened.
 */
export function DesignRoleDevices({ role, orgId }: {
  role: { functionKey: string; deviceIds: readonly string[]; confidence: number };
  orgId: string | null;
}) {
  const { t } = useTranslation("fleetDesign");
  const [opened, setOpened] = useState(false);
  const nameOf = useDeviceNames(opened ? role.deviceIds : [], orgId);
  const text = t("items.functionMeta", { count: role.deviceIds.length, pct: Math.round(role.confidence * 100) });
  if (role.deviceIds.length === 0) return <p className="text-xs text-muted-foreground">{text}</p>;
  return (
    <details className="text-xs text-muted-foreground" onToggle={(event) => { if (event.currentTarget.open) setOpened(true); }}>
      <summary className="w-fit cursor-pointer hover:underline">{text}</summary>
      {opened && (
        <ul className="mt-1 max-h-60 list-disc space-y-1 overflow-y-auto pl-5" data-testid={`fleet-design-devices-${role.functionKey}`}>
          {role.deviceIds.map((id) => (
            <li key={id}><IncidentDeviceLink deviceId={id} name={nameOf(id)} /></li>
          ))}
        </ul>
      )}
    </details>
  );
}
