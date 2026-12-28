import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import type { DeviceListEncryptionVolume } from "@breeze/shared";
import { formatNumber } from "@/lib/utils";
import { Drawer } from "../shared/Drawer";
import { EntityLink } from "../shared/EntityLink";
import RecoveryKeysPanel from "./RecoveryKeysPanel";
import { encryptionMethodLabel, encryptionStatusLabel } from "./encryptionLabels";

/** What the server puts in for a report without volumes: the system volume by its usual name, with no reading of its own. */
const ASSUMED_VOLUMES = ["C:", "Macintosh HD", "/dev/sda1"];

/**
 * The volumes the device sent. A report without any comes with one assumed row,
 * told apart by its name and by having neither state nor share: no agent sends
 * a volume like that.
 */
export function reportedVolumes(volumes: DeviceListEncryptionVolume[] | null | undefined): DeviceListEncryptionVolume[] {
  const [only] = volumes ?? [];
  if (volumes?.length === 1 && only && only.status === null && only.percentEncrypted === null && ASSUMED_VOLUMES.includes(only.drive)) return [];
  return volumes ?? [];
}

export interface EncryptionDetailsDrawerProps {
  deviceId: string;
  deviceName: string;
  /** The volumes the device reported (`reportedVolumes`). */
  volumes: DeviceListEncryptionVolume[];
  onClose(): void;
}

/**
 * One device's volumes and its recovery keys, opened from the Encryption
 * page's row. The keys panel keeps its own reads and checks.
 */
export default function EncryptionDetailsDrawer({ deviceId, deviceName, volumes, onClose }: EncryptionDetailsDrawerProps) {
  const { t } = useTranslation("security");
  return (
    <Drawer open onClose={onClose} title={<EntityLink kind="device" id={deviceId} name={deviceName} />} dataTestId="encryption-details">
      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {volumes.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="encryption-no-volumes">{t("securityEncryptionPage.noVolumesReported")}</p>
        ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs font-semibold uppercase text-muted-foreground">
                <th className="pb-2">{t("securityEncryptionPage.volume")}</th>
                <th className="pb-2">{t("securityEncryptionPage.encrypted")}</th>
                <th className="pb-2">{t("securityEncryptionPage.method")}</th>
                <th className="pb-2">{t("securityEncryptionPage.status")}</th>
              </tr>
            </thead>
            <tbody>
              {/* The device's report in its own order: a drive letter can be
                  empty or repeat (volumes with no mount point), so a row is
                  keyed by its place in the report. */}
              {volumes.map((v, index) => (
                <tr key={`${index}:${v.drive}`} data-testid={`encryption-volume-${v.drive}`}>
                  <td className="py-1 font-medium">{v.drive}</td>
                  <td className="py-1">
                    {v.encrypted === null ? (
                      <span className="text-muted-foreground">{t("securityEncryptionPage.unknown")}</span>
                    ) : v.encrypted ? (
                      <span className="text-success-ink">{t("securityEncryptionPage.yes")}</span>
                    ) : (
                      <span className="text-destructive-ink">{t("securityEncryptionPage.no")}</span>
                    )}
                  </td>
                  <td className="py-1 text-muted-foreground">{encryptionMethodLabel(v.method, t)}</td>
                  <td className="py-1 text-muted-foreground">
                    {encryptionStatusLabel(v.status, t)}
                    {typeof v.percentEncrypted === "number" ? ` (${formatNumber(Math.round(v.percentEncrypted))}%)` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        )}
        <div className="border-t pt-3">
          <RecoveryKeysPanel deviceId={deviceId} />
        </div>
      </div>
    </Drawer>
  );
}
