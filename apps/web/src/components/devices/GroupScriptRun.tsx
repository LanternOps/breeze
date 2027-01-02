import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  SCRIPT_RUN_GROUP_TARGET_CHANGED,
  SCRIPT_RUN_MAX_GROUPS,
  type ScriptAdmissionResult,
  type ScriptRunGroupPreview,
} from "@breeze/shared";
import { fetchWithAuth } from "@/stores/auth";
import { runAction, ActionError } from "@/lib/runAction";
import { isUnknownOutcome } from "@/lib/unknownOutcome";
import { usePermissions } from "@/lib/permissions";
import { navigateTo } from "@/lib/navigation";
import { scriptExecutionsHref } from "@/lib/deviceScriptsLink";
import { describeScriptExecuteError } from "@/lib/scriptExecute";
import { canRunPreview, parseScriptRunGroupPreview, readScriptRunGroupPreview } from "@/lib/scriptRunGroupPreview";
import { getOrgScope, orgScopeKey } from "@/hooks/useOrgScope";
import { useScopeChange } from "@/hooks/useScopeChange";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { Dialog } from "../shared/Dialog";
import { showToast } from "../shared/Toast";
import { useRunContextLabel } from "../common/RunContext";
import { admissionReasonsSummary } from "../scripts/admissionReason";
import { ownerOf } from "../scripts/schedule/scheduleRules";
import { useScheduleScript, type ScheduleTarget } from "../scripts/schedule/useScheduleScript";
import ScriptPickerModal, { type OSType, type Script, type ScriptRunAsSelection } from "./ScriptPickerModal";
import { GroupScriptRunTargets } from "./GroupScriptRunTargets";
import "../../lib/i18n";

/** How long a question that came back takes no press: the second half of a double click must not confirm it. */
const CHANGED_QUESTION_HOLD_MS = 1000;

const OS_TYPES: readonly OSType[] = ["windows", "macos", "linux"];
const isOSType = (os: string): os is OSType => (OS_TYPES as readonly string[]).includes(os);

/** Refusals of the groups themselves: said in the dialog, or in one message where no dialog is open. */
const GROUP_REFUSALS = new Set(["GROUP_NOT_FOUND", "PARTNER_GROUP_TARGET_UNSUPPORTED", "NO_TARGETS", "TOO_MANY_TARGETS"]);

/**
 * A chosen group as the question names it, fixed when Run script is pressed.
 * `orgId` is the group's own and never the header's: a schedule belongs to it.
 */
export type ScriptRunGroup = { id: string; name: string; owner?: string; partnerWide?: boolean; orgId?: string | null };

type Choice = { script: Script; runAs: ScriptRunAsSelection; parameters?: Record<string, unknown> };

type Run = { groups: ScriptRunGroup[]; scopeKey: string; preview: ScriptRunGroupPreview } & (
  /** Every device of the groups is left out: the reasons, and nothing to run. */
  | { stage: "none" }
  | { stage: "pick" }
  | { stage: "confirm"; choice: Choice; changed: boolean }
);

/** What a schedule is made for: the groups, so that devices that join later are in it. */
const scheduleTarget = (groups: ScriptRunGroup[]): ScheduleTarget => ({
  type: "groups",
  groups: groups.map(({ id, name, orgId, partnerWide }) => ({ id, name, orgId, partnerWide: partnerWide === true })),
});

/** Stands for any script where none is chosen yet: only the reasons that lie in the person or the groups are left. */
const ANY_SCRIPT = { id: "", name: "" };

/**
 * Runs one script on the chosen device groups (#3429).
 *
 * The run names the groups (`target: { type: "groups" }`), and so does the
 * preview that gives the question its number: one resolution on the server.
 * The question also says what is left out: a group that is no target, devices
 * waiting for admission, devices at sites the person has no access to.
 *
 * The run carries the number the person confirmed and the preview's digest.
 * When the groups stand for other devices by then, the server runs nothing and
 * answers the present number (409 GROUP_TARGET_CHANGED); the question comes
 * back with it and waits for a new press.
 *
 * **Schedule…** in the script dialog hands the groups to the flow editor
 * instead (#15673) and sends nothing. It also takes groups with more devices
 * than one run does: the script dialog then opens with running switched off.
 */
export function useGroupScriptRun({
  selectedGroupIds,
  organizationName,
  onRan,
  onStale,
}: {
  /** The groups ticked on the page. */
  selectedGroupIds: ReadonlySet<string>;
  /** The name of an organization, where the page has it. */
  organizationName: (orgId: string) => string | undefined;
  /** The run was queued on at least one device. */
  onRan: (groupIds: string[]) => void;
  /** No answer came, or a group is gone: the page reads its groups again. */
  onStale: () => void;
}): {
  start: (groups: ScriptRunGroup[]) => Promise<void>;
  /** The number of devices is being read before the script dialog opens. */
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
  /** The server refused this press: the same question takes no other. */
  const [refused, setRefused] = useState(false);
  // Counts up whenever a run starts or is dropped, so an answer that arrives
  // for an earlier one changes nothing.
  const token = useRef(0);
  const scheduling = useScheduleScript();
  // For the time after a read, and for a press in a dialog that may be gone by then.
  const latest = useRef({ run, scheduling, can });
  latest.current = { run, scheduling, can };

  const close = useCallback(() => {
    token.current += 1;
    setRun(null);
    setStarting(false);
    setSending(false);
    setHolding(false);
    setError(undefined);
    setRefused(false);
  }, []);
  useEffect(() => {
    if (!holding) return;
    const timer = setTimeout(() => setHolding(false), CHANGED_QUESTION_HOLD_MS);
    return () => clearTimeout(timer);
  }, [holding]);
  useScopeChange(close);
  // The number is read for the ticked groups: a changed selection drops the
  // read. The page may hand over a new set with the same groups.
  const selectionKey = [...selectedGroupIds].sort().join(" ");
  const latestStarting = useRef(starting);
  latestStarting.current = starting;
  useEffect(() => {
    if (latestStarting.current) close();
  }, [selectionKey, close]);

  const friendly = (code: string) =>
    code === "MFA_REQUIRED"
      ? t("devicesPage.toasts.mfaRequired")
      : code === SCRIPT_RUN_GROUP_TARGET_CHANGED
        ? t("deviceGroupsPage.scriptRun.changedNothingRan")
        : undefined;

  /** The reason of a refusal in plain words, with the names of the groups it is about. */
  const describe = (err: unknown, groups: ScriptRunGroup[], fallback: string): string => {
    // Two groups with the same name are told apart by their owner.
    const label = ({ name, owner }: ScriptRunGroup) =>
      owner && groups.filter((group) => group.name === name).length > 1 ? `${name} · ${owner}` : name;
    const names = new Map(groups.map((group) => [group.id, label(group)]));
    const ids = err instanceof ActionError ? (err.body as { groupIds?: unknown } | null | undefined)?.groupIds : undefined;
    const named = (Array.isArray(ids) ? ids : []).flatMap((id) => names.get(String(id)) ?? []);
    if (err instanceof ActionError && err.code === "GROUP_NOT_FOUND" && named.length > 0) {
      return t("deviceGroupsPage.scriptRun.groupsNotFound", { count: named.length, groups: named.join(", ") });
    }
    const reason = describeScriptExecuteError(err, t, names, fallback);
    return err instanceof ActionError && err.code === "PARTNER_GROUP_TARGET_UNSUPPORTED" && named.length > 0
      ? `${named.join(", ")}: ${reason}`
      : reason;
  };

  /** Why a run on this preview cannot start. */
  const cannotRun = (preview: ScriptRunGroupPreview): string =>
    preview.count === 0
      ? t("deviceGroupsPage.bulkScriptNoDevices")
      : t("deviceGroupsPage.bulkScriptTooManyDevices", { count: preview.count, max: preview.maxTargets });

  const start = async (groups: ScriptRunGroup[]) => {
    if (groups.length === 0 || starting) return;
    if (groups.length > SCRIPT_RUN_MAX_GROUPS) {
      showToast({ type: "error", message: t("scripts:scriptExecutionModal.groups.tooManyGroups", { max: SCRIPT_RUN_MAX_GROUPS }) });
      return;
    }
    const mine = ++token.current;
    const scopeKey = orgScopeKey(getOrgScope());
    const errorFallback = t("deviceGroupsPage.scriptRun.readFailed");
    setStarting(true);
    try {
      const preview = await readScriptRunGroupPreview(groups.map((group) => group.id), { errorFallback, friendly });
      if (token.current !== mine) return;
      setError(undefined);
      setRefused(false);
      const { available, blockFor } = latest.current.scheduling;
      // No picker in which nothing can be done: it reads the scripts, and
      // `blockFor` leaves an owner that is not known to the press.
      const target = scheduleTarget(groups);
      const onlySchedule = preview.count > preview.maxTargets
        && available && latest.current.can("scripts", "read") && ownerOf(target) !== "unknown" && blockFor(ANY_SCRIPT, target) === null;
      if (canRunPreview(preview) || onlySchedule) {
        setRun({ stage: "pick", groups, scopeKey, preview });
        return;
      }
      const leftOut = preview.outsideSites > 0 || preview.groups.some((group) => group.refused || group.execution.source !== "members");
      if (preview.count === 0 && leftOut) setRun({ stage: "none", groups, scopeKey, preview });
      else showToast({ type: "error", message: cannotRun(preview) });
    } catch (err) {
      // A 401 is the auth redirect's.
      if (token.current !== mine || (err instanceof ActionError && err.status === 401)) return;
      showToast({ type: "error", message: describe(err, groups, errorFallback) });
      if (err instanceof ActionError && err.code === "GROUP_NOT_FOUND") onStale();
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
    const { choice, groups, preview } = asked;
    const errorFallback = t("deviceGroupsPage.failedToRunScriptOnGroups");
    if (orgScopeKey(getOrgScope()) !== asked.scopeKey) {
      close();
      showToast({ type: "error", message: errorFallback });
      return;
    }
    const mine = token.current;
    setSending(true);
    setError(undefined);
    let unknown = false;
    let present: ScriptRunGroupPreview | null = null;
    try {
      const result = await runAction<ScriptAdmissionResult>({
        request: () =>
          fetchWithAuth(`/scripts/${choice.script.id}/execute`, {
            method: "POST",
            body: JSON.stringify({
              target: { type: "groups", groupIds: groups.map((group) => group.id) },
              confirmedCount: preview.count,
              previewDigest: preview.previewDigest,
              ...(choice.parameters ? { parameters: choice.parameters } : {}),
              runAs: choice.runAs,
            }),
          }),
        errorFallback,
        friendly,
        parseSuccess: (data) => {
          const answer = data as ScriptAdmissionResult | null;
          if (!Array.isArray(answer?.targets)) throw new Error("no targets in the answer");
          return answer;
        },
        suppressErrorToast: (status, code, body) => {
          // A server error can come after the script was queued, and a success
          // without the list of targets does not say what was.
          unknown = status >= 500 || isUnknownOutcome(status, code, body) || (status >= 200 && status < 300 && !code);
          if (code === SCRIPT_RUN_GROUP_TARGET_CHANGED) present = parseScriptRunGroupPreview((body as { preview?: unknown }).preview);
          // These are said in the dialog, below.
          return unknown || code === SCRIPT_RUN_GROUP_TARGET_CHANGED || GROUP_REFUSALS.has(code ?? "");
        },
      });

      const admitted = result.targets.filter((target) => target.admission === "admitted");
      const notAdmitted = result.targets.filter((target) => target.admission !== "admitted");
      const reasons = admissionReasonsSummary(t, notAdmitted);
      if (admitted.length === 0) {
        const message = notAdmitted.length > 0 ? t("deviceGroupsPage.bulkScriptNoneQueued", { reasons }) : errorFallback;
        if (token.current === mine) {
          setError(message);
          setRefused(true);
        } else showToast({ type: "error", message });
        return;
      }
      showToast({
        ...(notAdmitted.length > 0
          ? {
              type: "warning" as const,
              message: t("deviceGroupsPage.bulkScriptPartiallyQueued", {
                admitted: admitted.length,
                total: result.targets.length,
                refused: notAdmitted.length,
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
        onStale();
        return;
      }
      // A 401 is the auth redirect's.
      if (err instanceof ActionError && err.status === 401) return;
      const code = err instanceof ActionError ? err.code : undefined;
      const message = describe(err, groups, errorFallback);
      if (token.current !== mine) {
        // The dialog is gone. runAction has said the others already.
        if (code === SCRIPT_RUN_GROUP_TARGET_CHANGED || GROUP_REFUSALS.has(code ?? "")) showToast({ type: "error", message });
        return;
      }
      if (present) {
        setHolding(true);
        setRun({ ...asked, preview: present, changed: true });
        return;
      }
      setError(message);
      // A press the server asked to wait with can be made again.
      setRefused(!(err instanceof ActionError && err.status === 429));
      if (code === "GROUP_NOT_FOUND") onStale();
    } finally {
      if (token.current === mine) setSending(false);
    }
  };

  const osTypes = useMemo(() => {
    const known = run?.preview.osTypes.filter(isOSType) ?? [];
    return known.length > 0 ? known : undefined;
  }, [run]);

  const orgCounts = run?.preview.organizations ?? [];
  const namedOrgs = orgCounts
    .flatMap(({ orgId, count }) => {
      const name = organizationName(orgId);
      return name ? [{ orgId, name, count }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const unnamedOrgs = orgCounts.length - namedOrgs.length;
  const unnamedDevices = (run?.preview.count ?? 0) - namedOrgs.reduce((sum, org) => sum + org.count, 0);
  const runnable = run !== null && canRunPreview(run.preview);

  /** Leaves for the flow editor with the groups of `asked`. The dialog stays open when the page does. */
  const schedule = async (asked: Run, script: Script, runAs: ScriptRunAsSelection, parameters?: Record<string, unknown>) => {
    const isCurrent = () => latest.current.run === asked;
    const left = await scheduling.schedule({ script, runAs, parameters, target: scheduleTarget(asked.groups) }, { isCurrent });
    if (left && isCurrent()) close();
  };

  // Said in the script dialog as well: Schedule… leaves before the question.
  const note = run && [
    ...(runnable ? [] : [t("scriptSchedule:limitPerOrganization")]),
    ...(run.preview.outsideSites > 0 ? [t("deviceGroupsPage.scriptRun.outsideSites", { count: run.preview.outsideSites })] : []),
  ].join(" ");

  const dialogs = run && (
    <>
      <ScriptPickerModal
        isOpen={run.stage === "pick"}
        // The picker closes itself right after it hands over the script; by
        // then the question is up, and only Cancel in the picker ends the run.
        onClose={() => setRun((current) => (current?.stage === "pick" ? null : current))}
        onSelect={(script, runAs, parameters) => {
          if (!runnable) return false;
          setRun((current) => current && { ...current, stage: "confirm", choice: { script, runAs, parameters }, changed: false });
        }}
        deviceHostname={`${t("deviceGroupsPage.deviceCount", { count: run.preview.count })} · ${t("deviceGroupsPage.groupsSelected", { count: run.groups.length })}`}
        deviceOs={osTypes}
        runBlocked={runnable ? undefined : cannotRun(run.preview)}
        schedule={
          scheduling.available
            ? {
                blockFor: (script) => scheduling.blockFor(script, scheduleTarget(run.groups)),
                onSchedule: (script, runAs, parameters) => void schedule(run, script, runAs, parameters),
                busy: scheduling.busy,
                message: scheduling.message,
                note: note || undefined,
              }
            : undefined
        }
      />
      {run.stage === "none" && (
        <Dialog open onClose={close} title={t("deviceGroupsPage.runScript")} maxWidth="md" className="p-6">
          <div data-testid="group-script-none">
            <h3 className="text-base font-semibold text-foreground">{t("deviceGroupsPage.runScript")}</h3>
            <p className="mb-4 mt-1 text-sm text-muted-foreground">{cannotRun(run.preview)}</p>
            <GroupScriptRunTargets groups={run.groups} preview={run.preview} />
          </div>
          <div className="mt-6 flex justify-end">
            <button
              type="button"
              data-testid="group-script-none-close"
              onClick={close}
              className="rounded-md border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-muted"
            >
              {t("common:actions.close")}
            </button>
          </div>
        </Dialog>
      )}
      {run.stage === "confirm" && (
        <ConfirmDialog
          open
          variant="warning"
          title={t("devicesPage.confirmScriptRun")}
          message={
            runnable
              ? t("deviceGroupsPage.scriptRun.question", {
                  script: run.choice.script.name,
                  count: run.preview.count,
                  context: runContextLabel(run.choice.runAs),
                })
              : cannotRun(run.preview)
          }
          confirmLabel={t("common:actions.run")}
          isLoading={sending}
          confirmDisabled={holding || refused || !runnable}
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
                {runnable
                  ? t("deviceGroupsPage.scriptRun.changed", { count: run.preview.count })
                  : t("deviceGroupsPage.scriptRun.changedNothingRan")}
              </p>
            )}
          </div>
          <GroupScriptRunTargets groups={run.groups} preview={run.preview} />
          {orgCounts.length > 0 && (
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
          )}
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
