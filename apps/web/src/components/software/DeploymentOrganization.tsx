import { useTranslation } from "react-i18next";
import { useOrgStore } from "../../stores/orgStore";
import { EntityLink } from "../shared/EntityLink";

/** Whose deployments these are. Nothing while the organization's name is not known. */
export default function DeploymentOrganization({ orgId }: { orgId: string | null | undefined }) {
  const { t } = useTranslation("common");
  const name = useOrgStore((s) => s.organizations.find((org) => org.id === orgId)?.name);
  if (!orgId || !name) return null;
  return (
    <span className="flex min-w-0 items-center gap-1 text-sm text-muted-foreground" data-testid="deployment-organization">
      <span className="shrink-0">{t("labels.organization")}:</span>{" "}
      <EntityLink kind="org" id={orgId} name={name} />
    </span>
  );
}
