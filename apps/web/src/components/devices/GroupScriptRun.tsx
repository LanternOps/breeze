import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ScriptAdmissionResult } from "@breeze/shared";
import { fetchWithAuth } from "@/stores/auth";
import { runAction, ActionError } from "@/lib/runAction";
import { isUnknownOutcome } from "@/lib/unknownOutcome";
import { usePermissions } from "@/lib/permissions";
import { navigateTo } from "@/lib/navigation";
import { scriptExecutionsHref } from "@/lib/deviceScriptsLink";
import { getOrgScope, orgScopeKey } from "@/hooks/useOrgScope";
import { useScopeChange } from "@/hooks/useScopeChange";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { showToast } from "../shared/Toast";
import { useRunContextLabel } from "../common/RunContext";
import { admissionReasonsSummary } from "../scripts/admissionReason";
import ScriptPickerModal, { type OSType, type Script, type ScriptRunAsSelection } from "./ScriptPickerModal";
import "../../lib/i18n";

/**
 * Mirrors the `deviceIds` cap in the API's `executeScriptSchema`
 * (`apps/api/src/services/scriptRunRequest.ts`). Checked client-side so the
 * user gets a sentence naming the device count instead of a raw validation
 * error; the server still enforces it.
 */
const MAX_SCRIPT_TARGETS = 500;

/** How long a question that came back takes no press: the second half of a double click must not confirm it. */
const CHANGED_QUESTION_HOLD_MS = 1000;

/** A chosen group as the question names it, fixed when Run script is pressed. */
export type ScriptRunGroup = { id: string; name: string; owner?: string };

type Targets = {
  /** Every device of the groups, once each. */
  deviceIds: string[];
  osTypes: OSType[];
  countByGroup: Record<string, number>;
  /** How many of the devices each organization has. */
  countByOrg: Record<string, number>;
};

type Choice = { script: Script; runAs: ScriptRunAsSelection; parameters?: Record<string, unknown> };

type Run = { groups: ScriptRunGroup[]; scopeKey: string; targets: Targets } & (
  | { stage: "pick" }
  | { stage: "confirm"; choice: Choice; changed: boolean }
);

const sameDevices = (a: string[], b: string[]) => {
  const known = new Set(a);
  return a.length === b.length && b.every((id) => known.has(id));
};

/**
 * Runs one script on every device of the chosen groups (#3429).
 *
 * There is deliberately no `/device-groups/bulk` endpoint: this composes the
 * two canonical, access-checked routes. `GET /device-groups/:id/devices` per
 * group returns the members the caller may see; ONE `POST /scripts/:id/execute`
 * carries the de-duplicated devices, and the server checks every one again.
 *
 * The groups are read when Run script is pressed, so the question can name the
 * number of devices, and again when it is confirmed. If the devices are no
 * longer the same, nothing is sent and the question comes back with the new
 * number. If any group cannot be read, nothing runs: executing on the readable
 * subset would silently skip a group the person explicitly chose.
 */
export function useGroupScriptRun({
  organizationName,
  onRan,
  onNotKnown,
}: {
  /** The name of an organization, where the page has it. */
  organizationName: (orgId: string) => string | undefined;
  /** The run was queued on at least one device. */
  onRan: (groupIds: string[]) => void;
  /** No answer came: the page reads its groups again. */
  onNotKnown: () => void;
}): {
  start: (groups: ScriptRunGroup[]) => Promise<void>;
  /** The groups are being read before the script dialog opens. */
  starting: boolean;
  dialogs: ReactNode;
} {
  const { t } = useTranslation("devices");
  const { can } = usePermissions();
  const runContextLabel = useRunContextLabel();
  const [run, setRun] = useState<Run | null>(null);
  const [starting, setStarting] = useState(false);
  const [sending, setSending] = useState(false);
  const [holding, setHolding] = useState(false);
  const [error, setError] = useState<string>();
  // Counts up whenever a run starts or is dropped, so an answer that arrives
  // for an earlier one changes nothing.
  const token = useRef(0);

  const close = useCallback(() => {
    token.current += 1;
    setRun(null);
    setStarting(false);
    setSending(false);
    setHolding(false);
    setError(undefined);
  }, []);
  useEffect(() => {
    if (!holding) return;
    const timer = setTimeout(() => setHolding(false), CHANGED_QUESTION_HOLD_MS);
    return () => clearTimeout(timer);
  }, [holding]);
  useScopeChange(close);

  const readTargets = async (groups: ScriptRunGroup[]): Promise<Targets> => {
    const memberLists = await Promise.all(
      groups.map(async (group) => {
        const response = await fetchWithAuth(`/device-groups/${group.id}/devices`).catch(() => null);
        const body = await response?.json().catch(() => null);
        // A 200 whose body is not the `{ data: [...] }` envelope is a failure,
        // not an empty group.
        if (!response?.ok || !Array.isArray(body?.data)) {
          const detail = typeof body?.error === "string" ? `: ${body.error}` : "";
          throw new Error(`${t("deviceGroupsPage.bulkScriptMembershipFailed", { group: group.name })}${detail}`);
        }
        return (body.data as Array<{ deviceId?: unknown; orgId?: unknown; osType?: unknown }>).filter(
          (member): member is { deviceId: string; orgId?: string; osType?: OSType } => typeof member?.deviceId === "string",
        );
      }),
    );
    const members = memberLists.flat();
    const deviceIds = [...new Set(members.map((member) => member.deviceId))];
    if (deviceIds.length === 0) throw new Error(t("deviceGroupsPage.bulkScriptNoDevices"));
    if (deviceIds.length > MAX_SCRIPT_TARGETS) {
      throw new Error(t("deviceGroupsPage.bulkScriptTooManyDevices", { count: deviceIds.length, max: MAX_SCRIPT_TARGETS }));
    }
    const countByOrg: Record<string, number> = {};
    for (const orgId of new Map(members.map((member) => [member.deviceId, member.orgId ?? ""])).values()) {
      countByOrg[orgId] = (countByOrg[orgId] ?? 0) + 1;
    }
    return {
      deviceIds,
      countByOrg,
      osTypes: [...new Set(members.map((member) => member.osType).filter((os): os is OSType => Boolean(os)))],
      countByGroup: Object.fromEntries(
        groups.map((group, index) => [group.id, new Set(memberLists[index].map((member) => member.deviceId)).size]),
      ),
    };
  };

  const start = async (groups: ScriptRunGroup[]) => {
    if (groups.length === 0 || starting) return;
    const mine = ++token.current;
    const scopeKey = orgScopeKey(getOrgScope());
    setStarting(true);
    try {
      const targets = await readTargets(groups);
      if (token.current !== mine) return;
      setError(undefined);
      setRun({ stage: "pick", groups, scopeKey, targets });
    } catch (err) {
      if (token.current !== mine) return;
      showToast({ type: "error", message: err instanceof Error ? err.message : t("deviceGroupsPage.failedToRunScriptOnGroups") });
    } finally {
      if (token.current === mine) setStarting(false);
    }
  };

  const viewRuns = (scriptId: string) =>
    can("scripts", "read")
      ? {
          action: {
            label: t("deviceGroupsPage.scriptRun.viewRuns"),
            onClick: () => void navigateTo(scriptExecutionsHref(scriptId)),
          },
        }
      : {};

  const send = async (asked: Extract<Run, { stage: "confirm" }>) => {
    const mine = token.current;
    const { choice, groups } = asked;
    setSending(true);
    setError(undefined);
    let unknown = false;
    try {
      const targets = await readTargets(groups);
      if (token.current !== mine) return;
      if (orgScopeKey(getOrgScope()) !== asked.scopeKey) {
        setError(t("deviceGroupsPage.failedToRunScriptOnGroups"));
        return;
      }
      if (!sameDevices(asked.targets.deviceIds, targets.deviceIds)) {
        setHolding(true);
        setRun({ ...asked, targets, changed: true });
        return;
      }

      const result = await runAction<ScriptAdmissionResult>({
        // The same body as the device list sends (`executeScript`).
        request: () =>
          fetchWithAuth(`/scripts/${choice.script.id}/execute`, {
            method: "POST",
            body: JSON.stringify({
              deviceIds: asked.targets.deviceIds,
              ...(choice.parameters ? { parameters: choice.parameters } : {}),
              runAs: choice.runAs,
            }),
          }),
        errorFallback: t("deviceGroupsPage.failedToRunScriptOnGroups"),
        friendly: (code) => (code === "MFA_REQUIRED" ? t("devicesPage.toasts.mfaRequired") : undefined),
        parseSuccess: (data) => {
          const answer = data as ScriptAdmissionResult | null;
          if (!Array.isArray(answer?.targets)) throw new Error("no targets in the answer");
          return answer;
        },
        // A server error can come after the script was queued, and a success
        // without the list of targets does not say what was.
        suppressErrorToast: (status, code, body) =>
          (unknown = status >= 500 || isUnknownOutcome(status, code, body) || (status >= 200 && status < 300 && !code)),
      });

      const admitted = result.targets.filter((target) => target.admission === "admitted");
      const refused = result.targets.filter((target) => target.admission !== "admitted");
      const reasons = admissionReasonsSummary(t, refused);
      if (admitted.length === 0) {
        const message = refused.length > 0
          ? t("deviceGroupsPage.bulkScriptNoneQueued", { reasons })
          : t("deviceGroupsPage.failedToRunScriptOnGroups");
        if (token.current === mine) setError(message);
        else showToast({ type: "error", message });
        return;
      }
      showToast({
        ...(refused.length > 0
          ? {
              type: "warning" as const,
              message: t("deviceGroupsPage.bulkScriptPartiallyQueued", {
                admitted: admitted.length,
                total: result.targets.length,
                refused: refused.length,
                reasons,
              }),
            }
          : {
              type: "success" as const,
              message: t("deviceGroupsPage.bulkScriptQueued", { script: choice.script.name, count: admitted.length }),
            }),
        ...viewRuns(choice.script.id),
      });
      if (token.current !== mine) return;
      close();
      onRan(groups.map((group) => group.id));
    } catch (err) {
      if (unknown) {
        showToast({
          type: "warning",
          message: t("deviceGroupsPage.scriptRun.notKnown", { script: choice.script.name }),
          ...viewRuns(choice.script.id),
        });
        if (token.current !== mine) return;
        close();
        onNotKnown();
        return;
      }
      // A 401 is the auth redirect's. runAction already toasted the others; the
      // reason also stays beside the button.
      if (token.current !== mine || (err instanceof ActionError && err.status === 401)) return;
      setError(err instanceof Error ? err.message : t("deviceGroupsPage.failedToRunScriptOnGroups"));
    } finally {
      if (token.current === mine) setSending(false);
    }
  };

  const osTypes = useMemo(() => (run && run.targets.osTypes.length > 0 ? run.targets.osTypes : undefined), [run]);
  const overlap = run
    ? Object.values(run.targets.countByGroup).reduce((sum, count) => sum + count, 0) > run.targets.deviceIds.length
    : false;

  const orgCounts = Object.entries(run?.targets.countByOrg ?? {});
  const namedOrgs = orgCounts
    .flatMap(([orgId, count]) => {
      const name = organizationName(orgId);
      return name ? [{ orgId, name, count }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const unnamedOrgs = orgCounts.length - namedOrgs.length;
  const unnamedDevices = (run?.targets.deviceIds.length ?? 0) - namedOrgs.reduce((sum, org) => sum + org.count, 0);

  const dialogs = run && (
    <>
      <ScriptPickerModal
        isOpen={run.stage === "pick"}
        // The picker closes itself right after it hands over the script; by
        // then the question is up, and only Cancel in the picker ends the run.
        onClose={() => setRun((current) => (current?.stage === "pick" ? null : current))}
        onSelect={(script, runAs, parameters) =>
          setRun((current) => current && { ...current, stage: "confirm", choice: { script, runAs, parameters }, changed: false })
        }
        deviceHostname={`${t("deviceGroupsPage.deviceCount", { count: run.targets.deviceIds.length })} · ${t("deviceGroupsPage.groupsSelected", { count: run.groups.length })}`}
        deviceOs={osTypes}
      />
      {run.stage === "confirm" && (
        <ConfirmDialog
          open
          variant="warning"
          title={t("devicesPage.confirmScriptRun")}
          message={t("deviceGroupsPage.scriptRun.question", {
            script: run.choice.script.name,
            count: run.targets.deviceIds.length,
            context: runContextLabel(run.choice.runAs),
          })}
          confirmLabel={t("common:actions.run")}
          isLoading={sending}
          confirmDisabled={holding}
          onClose={() => {
            if (!sending) close();
          }}
          onConfirm={() => void send(run)}
          dialogTestId="group-script-confirm"
          confirmTestId="group-script-run"
        >
          {/* Always there, so that the text is read out when it appears. */}
          <div role="status" data-testid="group-script-status">
            {run.changed && (
              <p data-testid="group-script-changed" className="mb-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
                {t("deviceGroupsPage.scriptRun.changed", { count: run.targets.deviceIds.length })}
              </p>
            )}
          </div>
          <ul className="max-h-60 divide-y overflow-y-auto rounded-md border text-sm">
            {run.groups.map((group) => (
              <li key={group.id} data-testid={`group-script-group-${group.id}`} className="flex items-baseline justify-between gap-3 px-3 py-2">
                <span className="min-w-0 break-words">
                  {group.name}
                  {group.owner && <span className="block text-xs text-muted-foreground">{group.owner}</span>}
                </span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {t("deviceGroupsPage.deviceCount", { count: run.targets.countByGroup[group.id] ?? 0 })}
                </span>
              </li>
            ))}
          </ul>
          {overlap && <p className="mt-2 text-xs text-muted-foreground">{t("deviceGroupsPage.scriptRun.countedOnce")}</p>}
          <div data-testid="group-script-orgs" className="mt-3 text-sm">
            <p className="text-xs text-muted-foreground">
              {t("deviceGroupsPage.scriptRun.organizations", { count: orgCounts.length })}
            </p>
            <ul className="mt-1 max-h-40 divide-y overflow-y-auto rounded-md border">
              {namedOrgs.map((org) => (
                <li key={org.orgId} className="flex items-baseline justify-between gap-3 px-3 py-2">
                  <span className="min-w-0 break-words">{org.name}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {t("deviceGroupsPage.deviceCount", { count: org.count })}
                  </span>
                </li>
              ))}
              {unnamedOrgs > 0 && (
                <li className="flex items-baseline justify-between gap-3 px-3 py-2">
                  <span className="min-w-0 break-words">{t("deviceGroupsPage.scriptRun.unnamedOrganizations", { count: unnamedOrgs })}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {t("deviceGroupsPage.deviceCount", { count: unnamedDevices })}
                  </span>
                </li>
              )}
            </ul>
          </div>
          {error && (
            <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
              {error}
            </div>
          )}
        </ConfirmDialog>
      )}
    </>
  );

  return { start, starting, dialogs };
}
