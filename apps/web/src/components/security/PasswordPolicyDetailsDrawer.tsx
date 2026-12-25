import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import type { DeviceListPasswordPolicyCheck } from "@breeze/shared";
import { Drawer } from "../shared/Drawer";
import { MissingValue } from "../shared/states/MissingValue";

export interface PasswordPolicyDetailsDrawerProps {
  deviceName: string;
  /** The checks the `securityStatus` projection carries for the device. */
  checks: DeviceListPasswordPolicyCheck[];
  onClose(): void;
}

/** One device's password policy checks, opened from the Password policy page's row. */
export default function PasswordPolicyDetailsDrawer({ deviceName, checks, onClose }: PasswordPolicyDetailsDrawerProps) {
  const { t } = useTranslation("security");
  return (
    <Drawer open onClose={onClose} title={deviceName} dataTestId="password-policy-details">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="pb-2">{t("securityPasswordPolicyPage.rule")}</th>
              <th className="pb-2">{t("securityPasswordPolicyPage.result")}</th>
              <th className="pb-2">{t("securityPasswordPolicyPage.current")}</th>
              <th className="pb-2">{t("securityPasswordPolicyPage.required")}</th>
            </tr>
          </thead>
          <tbody>
            {checks.map((c) => (
              <tr key={c.key} data-testid={`password-check-${c.key}`}>
                <td className="py-1">{c.rule}</td>
                <td className="py-1">
                  {c.result === "unknown" ? (
                    <span className="text-muted-foreground">{t("securityPasswordPolicyPage.unknown")}</span>
                  ) : c.pass ? (
                    <span className="text-success-ink">{t("securityPasswordPolicyPage.pass")}</span>
                  ) : (
                    <span className="text-destructive-ink">{t("securityPasswordPolicyPage.fail")}</span>
                  )}
                </td>
                <td className="py-1 text-muted-foreground">{c.current ?? <MissingValue reason="notReported" filterable />}</td>
                <td className="py-1 text-muted-foreground">{c.required ?? <MissingValue reason="notReported" filterable />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Drawer>
  );
}
