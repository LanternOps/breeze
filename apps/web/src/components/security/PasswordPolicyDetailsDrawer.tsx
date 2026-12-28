import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import type { DeviceListPasswordPolicyCheck } from "@breeze/shared";
import { Drawer } from "../shared/Drawer";
import { EntityLink } from "../shared/EntityLink";
import { MissingValue } from "../shared/states/MissingValue";
import { passwordRuleLabel, passwordValueLabel } from "./passwordPolicyLabels";

export interface PasswordPolicyDetailsDrawerProps {
  deviceId: string;
  deviceName: string;
  /** The checks the `securityStatus` projection carries for the device. */
  checks: DeviceListPasswordPolicyCheck[];
  onClose(): void;
}

/** One device's password policy checks, opened from the Password policy page's row. */
export default function PasswordPolicyDetailsDrawer({ deviceId, deviceName, checks, onClose }: PasswordPolicyDetailsDrawerProps) {
  const { t } = useTranslation("security");
  return (
    <Drawer open onClose={onClose} title={<EntityLink kind="device" id={deviceId} name={deviceName} />} dataTestId="password-policy-details">
      <div className="flex-1 overflow-auto px-5 py-4">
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
                <td className="py-1">{passwordRuleLabel(c.rule, t)}</td>
                <td className="py-1">
                  {c.result === "unknown" ? (
                    <span className="text-muted-foreground">{t("securityPasswordPolicyPage.unknown")}</span>
                  ) : c.pass ? (
                    <span className="text-success-ink">{t("securityPasswordPolicyPage.pass")}</span>
                  ) : (
                    <span className="text-destructive-ink">{t("securityPasswordPolicyPage.fail")}</span>
                  )}
                </td>
                <td className="py-1 text-muted-foreground">{passwordValueLabel(c.current, t) ?? <MissingValue reason="notReported" filterable />}</td>
                <td className="py-1 text-muted-foreground">{passwordValueLabel(c.required, t) ?? <MissingValue reason="notReported" filterable />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Drawer>
  );
}
