import { useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchWithAuth } from "@/stores/auth";
import { ActionError } from "@/lib/runAction";
import { fetchAllPages, ListFetchError } from "@/lib/fetchAllPages";
import { useGroupExecutionVerdicts } from "@/lib/groupExecutionVerdicts";
import { applyAssignments, parseApplyFailure } from "../configurationPolicies/appliesTo/appliesToApi";
import { GroupExecutionNotice } from "../filters/GroupExecutionNotice";
import { Dialog } from "../shared/Dialog";
import { showToast } from "../shared/Toast";
import { ErrorState, StateRegion } from "../shared/states";
import { useRead } from "../shared/states/useRead";
import type { GroupOwnerScope } from "./partnerGroups";
import type { NamedPolicy } from "./GroupPolicies";

type ChosenGroup = { id: string; name: string; orgId?: string | null; ownerScope?: GroupOwnerScope };

type DialogProps = {
  /** The ticked groups. */
  groups: ChosenGroup[];
  onClose(): void;
  /** The policy is on every one of these groups now. */
  onApplied(policy: NamedPolicy, groupIds: string[]): void;
};

type ListedPolicy = NamedPolicy & {
  /** Null: a policy for all organizations. */
  orgId?: string | null;
  orgName?: string | null;
  access?: { reason?: string | null } | null;
};

/**
 * Every active policy this person may assign: the route answers at most 100 at
 * once. Not those of the MSP that only the MSP assigns; a person for some sites
 * may not edit a policy, but may assign it to a group of their site.
 */
async function readActivePolicies(url: string, signal: AbortSignal): Promise<ListedPolicy[]> {
  const policies = await fetchAllPages<ListedPolicy>(async (page, limit) => {
    signal.throwIfAborted();
    const response = await fetchWithAuth(`${url}&limit=${limit}&page=${page}`, { signal });
    if (!response.ok) throw new ListFetchError(response.status, `Policies read failed (status ${response.status})`);
    return response.json();
  }, { strictShape: true });
  if (policies === null) throw new Error("Policies response was empty");
  return policies.filter((policy) => !policy.access?.reason?.startsWith("msp_managed_"));
}

/**
 * Whether the policy can be assigned to every one of these groups. A policy for
 * all organizations fits any group; one of an organization fits only groups of
 * that organization. An owner the page does not know leaves nothing out: the
 * server decides.
 */
function fitsGroups(policy: ListedPolicy, groups: ChosenGroup[]): boolean {
  if (!policy.orgId) return true;
  return groups.every((group) => group.ownerScope !== "partner"
    && (group.orgId === undefined || group.orgId === policy.orgId));
}

/** Applies one configuration policy to the ticked device groups. */
export function GroupPolicyDialog({ open, ...props }: DialogProps & { open: boolean }) {
  const { t } = useTranslation("devices");
  const [submitting, setSubmitting] = useState(false);
  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!submitting) props.onClose();
      }}
      title={t("deviceGroupsPage.applyPolicyToGroups")}
      labelledBy="bulk-policy-title"
      maxWidth="md"
      className="p-6"
    >
      {/* Its own component: each opening starts without a choice and reads the policies. */}
      <PolicyForm {...props} submitting={submitting} setSubmitting={setSubmitting} />
    </Dialog>
  );
}

function PolicyForm({ groups, onClose, onApplied, submitting, setSubmitting }: DialogProps & {
  submitting: boolean;
  setSubmitting(submitting: boolean): void;
}) {
  const { t } = useTranslation("devices");
  const [policyId, setPolicyId] = useState("");
  const [refusal, setRefusal] = useState<string>();
  const policies = useRead("/configuration-policies?status=active", readActivePolicies);
  const verdicts = useGroupExecutionVerdicts(groups.map((group) => group.id), { enabled: policyId !== "", policyId });
  const offered = policies.data?.filter((policy) => fitsGroups(policy, groups));
  const choice = offered?.find((policy) => policy.id === policyId);

  const optionText = (policy: ListedPolicy) => {
    const owner = policy.orgId === null ? t("partnerGroups.partner") : policy.orgName;
    return owner ? `${policy.name} · ${owner}` : policy.name;
  };

  // One staged Apply with one add per group (#12467): all of them land or none
  // does, and a collision names its group instead of a partial "N failed".
  const apply = async () => {
    if (!choice || groups.length === 0) return;
    const fallback = t("deviceGroupsPage.failedToApplyPolicyToGroups");
    setSubmitting(true);
    setRefusal(undefined);
    try {
      await applyAssignments(
        choice.id,
        {
          add: groups.map((group) => ({ level: "device_group" as const, targetId: group.id, priority: 0 })),
          update: [],
          remove: [],
        },
        {
          toastConflict: true,
          friendly: (_code, message, body) => {
            const failure = parseApplyFailure(body);
            const group = failure.entry?.op === "add" ? groups[failure.entry.index] : undefined;
            return group
              ? t("deviceGroupsPage.policyRefusedForGroup", { group: group.name, reason: failure.message ?? message })
              : undefined;
          },
        },
      );
      onApplied({ id: choice.id, name: choice.name }, groups.map((group) => group.id));
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: "error", message: fallback });
      setRefusal(err instanceof ActionError ? err.message : fallback);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div data-testid="bulk-policy-dialog">
      <h2 id="bulk-policy-title" className="text-lg font-semibold">
        {t("deviceGroupsPage.applyPolicyToGroups")}
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">
        {t("deviceGroupsPage.policyOnGroupsPrompt", { count: groups.length })}
      </p>
      <StateRegion label={t("deviceGroupsPage.policy2")} className="mt-4">
        {policies.error ? (
          <ErrorState
            testId="bulk-policy-choices-error"
            size="sm"
            kind={policies.error.kind === "timeout" ? "timeout" : "error"}
            title={t("deviceGroupsPage.policies.choicesFailed")}
            onRetry={policies.error.retryable ? policies.reload : undefined}
          />
        ) : (
          <>
            <label htmlFor="bulk-policy-select" className="text-sm font-medium">
              {t("deviceGroupsPage.policy2")}
            </label>
            <select
              id="bulk-policy-select"
              value={policyId}
              disabled={offered === undefined || submitting}
              data-state-loading={offered === undefined ? "" : undefined}
              aria-describedby="bulk-policy-priority"
              onChange={(event) => setPolicyId(event.target.value)}
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="">
                {offered === undefined ? t("common:states.loading") : t("deviceGroupsPage.selectAPolicy")}
              </option>
              {offered?.map((policy) => (
                <option key={policy.id} value={policy.id}>
                  {optionText(policy)}
                </option>
              ))}
            </select>
            <p id="bulk-policy-priority" className="mt-1 text-xs text-muted-foreground">
              {t("policies:configurationPolicies.appliesToPanel.priorityHint")} {t("deviceGroupsPage.policies.priorityNote")}
            </p>
            {offered?.length === 0 && (
              <p className="mt-2 text-sm text-muted-foreground">
                {policies.data?.length === 0
                  ? t("deviceGroupsPage.policies.noneActive")
                  : t("deviceGroupsPage.policies.noneFits")}
              </p>
            )}
          </>
        )}
      </StateRegion>
      {/* What the policy will not do through a chosen group, before it is applied. */}
      {policyId && groups.map((group) => (
        <GroupExecutionNotice
          key={group.id}
          context="policy"
          groupName={group.name}
          verdict={verdicts.verdictFor(group.id)}
          partnerWide={group.ownerScope === "partner"}
          className="mt-2"
        />
      ))}
      {refusal && (
        <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {refusal}
        </div>
      )}
      <div className="mt-6 flex flex-wrap justify-end gap-3">
        <button
          type="button"
          onClick={() => {
            if (!submitting) onClose();
          }}
          className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
        >
          {t("deviceGroupsPage.cancel")}
        </button>
        <button
          type="button"
          onClick={() => void apply()}
          disabled={submitting || !choice}
          className="inline-flex min-h-10 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {submitting ? t("deviceGroupsPage.applying") : t("deviceGroupsPage.applyPolicy")}
        </button>
      </div>
    </div>
  );
}
