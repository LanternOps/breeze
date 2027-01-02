import { useTranslation } from "react-i18next";
import { formatDateTime } from "@/lib/dateTimeFormat";
import { Drawer } from "../shared/Drawer";
import { targetSummary } from "./PeripheralPolicyTargets";
import type { PeripheralPolicy } from "./peripheralView";

const EXCEPTION_WORDS = ["vendor", "product", "serialNumber", "reason"] as const;

/** A policy for somebody who may not change it: the same facts as in its form, and no field. */
export function PeripheralPolicyView({ policy, note, onClose }: { policy: PeripheralPolicy; note: string; onClose: () => void }) {
  const { t } = useTranslation("peripherals");
  const exceptions = policy.exceptions ?? [];
  const facts: Array<[string, string | null]> = [
    [
      t("peripheralPolicyForm.deviceClass"),
      t(/* i18n-dynamic */ `peripheralPolicyForm.classes.${policy.deviceClass}`, { defaultValue: policy.deviceClass }),
    ],
    [
      t("peripheralPolicyForm.action"),
      t(/* i18n-dynamic */ `peripheralPolicyForm.actions.${policy.action}`, { defaultValue: policy.action }),
    ],
    [t("common:labels.status"), policy.isActive ? t("common:states.active") : t("common:states.inactive")],
    [t("peripheralPolicyForm.appliesTo"), targetSummary(policy, t)],
  ];
  return (
    <Drawer open onClose={onClose} title={policy.name} width="max-w-2xl" dataTestId="peripheral-policy-view">
      <div
        // Nothing in it takes the focus: without a stop here the keyboard could not scroll.
        role="region"
        aria-label={policy.name}
        tabIndex={0}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        {note && <p className="text-sm text-muted-foreground">{note}</p>}
        <dl className="grid gap-4 sm:grid-cols-2">
          {facts.map(([label, value]) => value && (
            <div key={label}>
              <dt className="text-sm font-medium">{label}</dt>
              <dd className="mt-1 text-sm">{value}</dd>
            </div>
          ))}
        </dl>
        <div>
          <h3 className="text-sm font-medium">{t("peripheralPolicyForm.exceptions")}</h3>
          {exceptions.length === 0 ? (
            <p className="mt-1 text-xs text-muted-foreground">{t("peripheralPolicyForm.noExceptions")}</p>
          ) : (
            <ul className="mt-2 space-y-3">
              {exceptions.map((exception, index) => (
                <li key={index} className="rounded-md border bg-muted/10 p-3 text-sm">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t("peripheralPolicyForm.exceptionNumber", { number: index + 1 })}
                  </p>
                  {EXCEPTION_WORDS.map((field) => exception[field] ? (
                    <p key={field} className="wrap-break-word">
                      {`${t(/* i18n-dynamic */ `peripheralPolicyForm.${field}`)}: ${String(exception[field])}`}
                    </p>
                  ) : null)}
                  <p>{`${t("peripheralPolicyForm.allow")} ${exception.allow === false ? t("common:labels.no") : t("common:labels.yes")}`}</p>
                  {typeof exception.expiresAt === "string" && exception.expiresAt && (
                    <p>{`${t("peripheralPolicyForm.expiresAt")}: ${formatDateTime(exception.expiresAt)}`}</p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Drawer>
  );
}
