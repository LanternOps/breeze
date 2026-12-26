import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import type { DeviceListEncryptionVolume } from "@breeze/shared";
import { formatNumber } from "@/lib/utils";
import { Drawer } from "../shared/Drawer";
import RecoveryKeysPanel from "./RecoveryKeysPanel";
import { encryptionMethodLabel, encryptionStatusLabel } from "./encryptionLabels";

export interface EncryptionDetailsDrawerProps {
  deviceId: string;
  deviceName: string;
  /** The volumes the `securityStatus` projection carries for the device. */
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
    <Drawer open onClose={onClose} title={deviceName} dataTestId="encryption-details">
      <div className="space-y-4">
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
        <div className="border-t pt-3">
          <RecoveryKeysPanel deviceId={deviceId} />
        </div>
      </div>
    </Drawer>
  );
}
