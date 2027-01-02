import { useId, useState, type SyntheticEvent } from "react";
import { Building2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { applyOrgSwitch, consumeSwitchToast } from "../../../lib/orgSwitch";
import { replaceUrl } from "../../../lib/replaceUrl";
import { useOrgStore } from "../../../stores/orgStore";

/**
 * Asked before the wizard's first step: a deployment goes to one organization
 * and none is chosen. The header moves to it and the page stays, so the package
 * and the devices the wizard was opened with are kept.
 */
export default function OrganizationStep({ devicesChosen = false, ownedPackage, onChosen }: {
  /** The wizard was opened with devices, possibly of several organizations. */
  devicesChosen?: boolean;
  /** The wizard was opened for a package that belongs to one organization: no other can use it. */
  ownedPackage?: { name: string; orgId: string };
  onChosen?: () => void;
}) {
  const { t } = useTranslation(["policies", "common", "scripts"]);
  const selectId = useId();
  const allOrganizations = useOrgStore((s) => s.organizations);
  const organizations = ownedPackage
    ? allOrganizations.filter((org) => org.id === ownedPackage.orgId)
    : allOrganizations;
  const [orgId, setOrgId] = useState(ownedPackage?.orgId ?? "");

  const goOn = async (event: SyntheticEvent) => {
    event.preventDefault();
    const org = organizations.find((item) => item.id === orgId);
    if (!org) return;
    // "Switch and stay" is an address with a hash; without one this is the library.
    if (!window.location.hash) replaceUrl(`${window.location.pathname}${window.location.search}#catalog`);
    const here = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    try {
      await applyOrgSwitch(org.id, t("common:layout.org.toast.switched", { name: org.name }), here);
    } catch (err) {
      // The header moved before the failure, so the wizard goes on for that organization.
      consumeSwitchToast();
      console.error("[software] organization switch for a deployment failed", err);
    }
    onChosen?.();
  };

  return (
    <div
      data-testid="deployment-needs-org"
      className="flex flex-col items-center rounded-lg border border-dashed px-6 py-12 text-center"
    >
      <Building2 className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
      <h3 className="mt-3 text-base font-semibold">{t("common:layout.orgRequired.title")}</h3>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">
        {organizations.length === 0
          ? t("common:layout.org.noneAvailable")
          : ownedPackage
            ? t("policies:software.deploymentWizard.organizationOwnsPackage", {
                name: ownedPackage.name,
                organization: organizations[0]!.name,
              })
          : devicesChosen
            ? t("policies:software.deploymentWizard.allOrgsDevicesChosen")
            : t("policies:software.deploymentWizard.allOrgsSelectOrganization")}
      </p>
      {organizations.length > 0 && (
        <form onSubmit={goOn} className="mt-5 flex w-full max-w-md flex-col gap-3 text-left sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1 space-y-1">
            <label htmlFor={selectId} className="block text-sm font-medium">{t("common:labels.organization")}</label>
            <select
              id={selectId}
              value={orgId}
              onChange={(event) => setOrgId(event.target.value)}
              data-testid="deployment-needs-org-select"
              className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="" disabled>{t("scripts:scriptsPage.library.chooseOrg")}</option>
              {organizations.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
            </select>
          </div>
          <button
            type="submit"
            disabled={!orgId}
            data-testid="deployment-needs-org-continue"
            className="inline-flex h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("policies:software.deploymentWizard.continueWithOrganization")}
          </button>
        </form>
      )}
    </div>
  );
}
