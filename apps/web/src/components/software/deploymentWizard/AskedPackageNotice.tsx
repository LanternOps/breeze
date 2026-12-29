import { useTranslation } from "react-i18next";
import { ErrorState } from "../../shared/states";

/** Why the package the wizard was opened from cannot be selected. */
export type AskedPackageProblem =
  | "notFound"
  | "unread"
  | "versionsUnread"
  | "noVersion"
  | "oneOrganization";

const REASON_KEYS = {
  notFound: "software.deploymentWizard.askedPackage.notFound",
  unread: "software.deploymentWizard.askedPackage.unread",
  versionsUnread: "software.deploymentWizard.askedPackage.versionsUnread",
  noVersion: "software.deploymentWizard.askedPackage.noVersion",
  oneOrganization: "software.deploymentWizard.askedPackage.oneOrganization",
} as const satisfies Record<AskedPackageProblem, string>;

/**
 * Says which package was asked for and why none is selected, so nobody deploys
 * another one by accident. Shown until the person picks a package. Also said of
 * a package that was selected and had to be taken out.
 */
export function AskedPackageNotice({
  name,
  problem,
  takenOut = false,
  onRetry,
}: {
  name?: string;
  problem: AskedPackageProblem;
  takenOut?: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation("policies");
  const title = name
    ? takenOut
      ? t("software.deploymentWizard.askedPackage.titleTakenOut", { name })
      : t("software.deploymentWizard.askedPackage.title", { name })
    : t("software.deploymentWizard.askedPackage.titleNoName");
  const text = `${t(/* i18n-dynamic */ REASON_KEYS[problem])} ${t("software.deploymentWizard.askedPackage.pickOne")}`;
  if (problem === "unread") {
    return (
      <ErrorState
        size="sm"
        title={title}
        message={text}
        onRetry={onRetry}
        testId="deployment-asked-package-notice"
        retryTestId="deployment-asked-package-retry"
      />
    );
  }
  return (
    <div
      role="status"
      data-testid="deployment-asked-package-notice"
      className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-warning-ink"
    >
      <p className="font-medium">{title}</p>
      <p className="mt-1">{text}</p>
    </div>
  );
}
