import { Fragment, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { fetchWithAuth } from "@/stores/auth";
import { usePermissions } from "@/lib/permissions";
import { EntityLink } from "../shared/EntityLink";
import ReadFailed from "../shared/ReadFailed";
import { readBody, useRead } from "../shared/states/useRead";

export type NamedPolicy = { id: string; name: string };

/** What was changed from this page about the configuration policies of a group. */
export type GroupPolicyChange = {
  /** Another number reads them again. */
  version: number;
  /** When, to tell an answer from before the change. */
  at: number;
  /** The policies applied here, shown until the next answer names them. */
  applied: NamedPolicy[];
};

type Assignment = { assignment: { configPolicyId: string }; policyName: string; policyStatus: string };

const unique = (policies: NamedPolicy[]): NamedPolicy[] =>
  [...new Map(policies.map((policy) => [policy.id, policy])).values()];

async function readActivePolicies(url: string): Promise<NamedPolicy[]> {
  const body = await readBody<{ data?: unknown }>(await fetchWithAuth(url));
  if (!Array.isArray(body?.data)) throw new Error("The assignments answer is not a list");
  return unique((body.data as Assignment[])
    .filter((row) => row.policyStatus === "active")
    .map((row) => ({ id: row.assignment.configPolicyId, name: row.policyName })));
}

/**
 * The active configuration policies of a group, on its card. The list of the
 * groups names the first one only (`listed`); with one there, the assignments
 * of the group are read for all of them.
 */
export function GroupPolicies({ groupId, listed, change }: {
  groupId: string;
  listed?: NamedPolicy;
  change?: GroupPolicyChange;
}) {
  const { t } = useTranslation("devices");
  const { can } = usePermissions();
  const url = listed || change?.applied.length
    ? `/configuration-policies/assignments/target?level=device_group&targetId=${encodeURIComponent(groupId)}`
    : null;
  const read = useRead(url, readActivePolicies, { keepOnFailure: () => true });

  // A change is read at once, also one from elsewhere that the list tells by
  // naming another policy; the first read of a group is the hook's own.
  const version = change?.version ?? 0;
  const listedId = listed?.id;
  const seen = useRef({ version, url, listedId });
  const { reload } = read;
  useEffect(() => {
    const before = seen.current;
    seen.current = { version, url, listedId };
    const changed = before.version !== version || (before.listedId !== undefined && before.listedId !== listedId);
    if (changed && before.url !== null && before.url === url) reload();
  }, [version, url, listedId, reload]);

  const answered = read.data !== null && !read.loading && !read.error
    && (!change || (read.loadedAt?.getTime() ?? 0) >= change.at);
  const policies = unique([
    ...(read.data ?? []),
    ...(listed ? [listed] : []),
    ...(answered ? [] : change?.applied ?? []),
  ]);

  return (
    <div data-testid={`group-policies-${groupId}`} className="min-w-0">
      <span className="inline-block max-w-full rounded-md border bg-muted px-2 py-0.5 [overflow-wrap:anywhere]">
        {policies.length === 0 ? t("deviceGroupsPage.noPolicy") : (
          <>
            {t("deviceGroupsPage.policies.assigned", { count: policies.length })}{" "}
            {policies.map((policy, index) => (
              <Fragment key={policy.id}>
                {index > 0 && ", "}
                <EntityLink
                  kind="policy"
                  id={can("devices", "read") ? policy.id : ""}
                  name={policy.name}
                  tone="muted"
                  className="min-h-0"
                />
              </Fragment>
            ))}
          </>
        )}
      </span>
      {read.error && !read.error.retryable && <p>{t("deviceGroupsPage.policies.othersNotRead")}</p>}
      {read.error?.retryable && (
        <ReadFailed message={t("deviceGroupsPage.policies.othersNotRead")} onRetry={reload} retrying={read.loading} />
      )}
    </div>
  );
}
