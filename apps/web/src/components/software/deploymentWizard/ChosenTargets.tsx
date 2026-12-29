import { useTranslation } from "react-i18next";
import type { FilterCondition, FilterConditionGroup } from "@breeze/shared";
import { asList } from "@/lib/asList";
import { fetchAllSites } from "@/lib/fetchAllSites";
import { fetchWithAuth } from "../../../stores/auth";
import { describeFilterConditions } from "../../devices/filterMigration";
import { readBody, useRead } from "../../shared/states";

type Named = { id: string; name: string };

/** What the person chose as the target, in the terms the request sends it. */
export type ChosenTarget =
  | { type: "devices"; ids: string[]; names: ReadonlyMap<string, string>; reading: boolean; onRetry: () => void }
  | { type: "groups"; ids: string[]; partnerWide: boolean }
  | { type: "filter"; filter: FilterConditionGroup };

function filterUses(group: FilterConditionGroup, key: string): boolean {
  return group.conditions.some((entry: FilterCondition | FilterConditionGroup) =>
    "conditions" in entry ? filterUses(entry, key) : entry.field === key,
  );
}

async function readGroups(url: string, signal: AbortSignal): Promise<Named[]> {
  // Partner groups span the organizations, so the header's one is not sent along.
  const init = url === PARTNER_GROUPS_URL ? { signal, skipOrgIdInjection: true } : { signal };
  return asList<Named>(await readBody<unknown>(await fetchWithAuth(url, init)), "groups");
}
const PARTNER_GROUPS_URL = "/device-groups?ownerScope=partner";

/**
 * The review step's list of what was chosen: each device, group or filter
 * condition by name. A long list scrolls; nothing of it is left out.
 */
export function ChosenTargets({ target, org }: { target: ChosenTarget; org: { id: string; name?: string } | null }) {
  const { t } = useTranslation("policies");
  const orgId = org ? encodeURIComponent(org.id) : null;
  const partnerWide = target.type === "groups" && target.partnerWide;
  const needsGroups = target.type === "groups" || (target.type === "filter" && filterUses(target.filter, "groupId"));
  const needsSites = target.type === "filter" && filterUses(target.filter, "siteId");
  const groups = useRead(
    !needsGroups ? null : partnerWide ? PARTNER_GROUPS_URL : orgId ? `/device-groups?orgId=${orgId}` : "/device-groups",
    readGroups,
  );
  const sites = useRead(needsSites ? (orgId ? `/orgs/sites?organizationId=${orgId}` : "/orgs/sites") : null, (url, signal) =>
    fetchAllSites<Named>(url, { signal }),
  );

  const names =
    target.type === "devices" ? target.names : new Map((groups.data ?? []).map((group) => [group.id, group.name]));
  const reading =
    target.type === "devices"
      ? target.reading
      : (needsGroups && !groups.data && !groups.error) || (needsSites && !sites.data && !sites.error);
  const failed = groups.error !== null || sites.error !== null;
  const items =
    target.type === "filter"
      ? reading || failed
        ? []
        : describeFilterConditions(target.filter, undefined, {
            groups: groups.data ?? undefined,
            sites: sites.data ?? undefined,
            orgs: org?.name ? [{ id: org.id, name: org.name }] : undefined,
          })
      : target.ids.flatMap((id) => names.get(id) ?? []).sort((a, b) => a.localeCompare(b));
  const unnamed = target.type === "filter" || reading || failed ? 0 : target.ids.length - items.length;
  const retry = () => {
    if (target.type === "devices") target.onRetry();
    if (needsGroups) groups.reload();
    if (needsSites) sites.reload();
  };

  return (
    <div className="mt-2 space-y-1 text-xs" data-testid="deployment-review-chosen">
      {reading && (
        <p role="status" className="text-muted-foreground">
          {t("software.deploymentWizard.chosen.reading")}
        </p>
      )}
      {target.type === "filter" && items.length > 1 && <p>{t("software.deploymentWizard.chosen.allOf")}</p>}
      {items.length > 0 && (
        <ul
          // Focusable, so that a long list scrolls with the keyboard as well.
          tabIndex={0}
          aria-label={t("software.deploymentWizard.targets")}
          className="max-h-40 space-y-0.5 overflow-y-auto break-words rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {items.map((item, index) => (
            <li key={`${index}-${item}`}>{item}</li>
          ))}
        </ul>
      )}
      {(failed || unnamed > 0) && (
        <p role="alert" className="text-destructive">
          {failed
            ? t("software.deploymentWizard.chosen.failed")
            : target.type === "groups"
              ? t("software.deploymentWizard.chosen.unnamedGroups", { count: unnamed })
              : t("software.deploymentWizard.chosen.unnamedDevices", { count: unnamed })}{" "}
          <button
            type="button"
            onClick={retry}
            data-testid="deployment-review-chosen-retry"
            className="font-medium underline underline-offset-4"
          >
            {t("software.deploymentWizard.tryAgain")}
          </button>
        </p>
      )}
    </div>
  );
}
