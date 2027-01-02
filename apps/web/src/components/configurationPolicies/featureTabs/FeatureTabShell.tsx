import { scrollWithinNearest } from '@/lib/scrollWithin';
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Loader2, Trash2, RotateCcw, PenLine } from "lucide-react";
import { useTranslation } from "react-i18next";
import { i18n } from "@/lib/i18n";
import { ConfirmDialog } from "@/components/shared/ConfirmDialog";
import ReadFailed from "@/components/shared/ReadFailed";
import { StateRegion } from "@/components/shared/states/StateRegion";
import { FeatureDirtyContext, FeatureDirtyReporterContext, useFeatureReadOnly } from "./featureEditing";
import { featureStateLabel } from "../page/featureState";
import { FeatureSaveViewContext } from "../page/featureSaveContext";
import LostAnswerNotice from "../page/LostAnswerNotice";
import { formatNumber } from "@/lib/i18n/format";
import { deviceCountPhrase, policyCountPhrase, reachPhrase, saveReach, type ReachContext, type SaveReach } from "../page/ReachLine";
import { GroupExecutionNotice } from "@/components/filters/GroupExecutionNotice";
import { useGroupExecutionVerdicts } from "@/lib/groupExecutionVerdicts";
import { useFeaturePolicy } from "./featurePolicyContext";
import MaturityBadge from "@/components/shared/MaturityBadge";
import { isExecutionGatedFeatureType, isRestrictOnlyFromSelfReportedGroup, type FeatureKey, type GroupExecutionVerdict } from "@breeze/shared";
import type { FeatureType } from "./types";

/**
 * Policy features that carry a maturity registry key, by feature type. The one
 * map for the rail item and the tab heading.
 */
export const POLICY_FEATURE_MATURITY: Partial<Record<FeatureType, FeatureKey>> = {
  pam: "pam",
  peripheral_control: "peripheral_control",
  wake_on_lan: "wol_policy",
};

/** `filtered`: an assignment of the group also has a role or operating system filter. */
type ExecutionGroup = { id: string; name: string; filtered?: boolean };

/**
 * What the policy page knows about the open feature and the device groups that
 * do not run on all their members. Without a provider the shell words every
 * feature by the policy's whole reach.
 */
export type FeatureExecution = {
  /** The feature the page shows. */
  featureType: FeatureType;
  /** Every feature the policy carries, its own and its parent's. */
  featureTypesOn: readonly FeatureType[];
  /** The reach answer's `execution`; absent when every group runs on its members, or when that is not known. */
  execution?: { direct: number; throughChildren: number; groups: ReadonlyArray<ExecutionGroup> };
};

export const FeatureExecutionContext = createContext<FeatureExecution | null>(null);

type ExecutionNotice = { group: ExecutionGroup; verdict: GroupExecutionVerdict; context: "execution" | "policy" };

const NO_GROUPS: NonNullable<FeatureExecution["execution"]>["groups"] = [];

/**
 * A feature that reaches nothing but the devices a group runs on. Remote
 * access, containment and the Assist permission level also make a group's other
 * members stricter, so their saves reach every member.
 */
function onlyRuns(type: FeatureType): boolean {
  return isExecutionGatedFeatureType(type) && !isRestrictOnlyFromSelfReportedGroup(type) && type !== "helper";
}

/**
 * The reach on Save. A policy whose features all only run counts the devices
 * they run on; as soon as a feature that reaches every member is on, it counts
 * every member and the notice above the button says the rest.
 */
function saveReachPhrase(value: SaveReach, ctx: ReachContext | null, execution: FeatureExecution["execution"] | null): string {
  if (!execution || value.devices === 0) return reachPhrase(value);
  // As `saveReach` counts: the policy's own targets only while they are in force.
  const own = value.kind === "reaches" && ctx?.status === "active" ? execution.direct : 0;
  const devices = own + execution.throughChildren;
  if (devices > 0) return reachPhrase({ ...value, devices });
  // None admitted, which is not the same as none this person can see.
  const none = i18n.t("policies:configurationPolicies.reachLine.deviceCount", { count: 0, formatted: formatNumber(0) });
  return value.kind === "in_use_through"
    ? i18n.t("policies:configurationPolicies.reachLine.inUseThrough", { policies: policyCountPhrase(value.policies), devices: none })
    : i18n.t("policies:configurationPolicies.reachLine.reaches", { devices: none });
}

type FeatureTabShellProps = {
  /** The policy feature this tab edits; a Beta feature shows the Beta badge by its title. */
  featureType?: FeatureType;
  title: string;
  description: string;
  icon: ReactNode;
  isConfigured: boolean;
  /**
   * When the tab is configured (a feature link exists) but the feature is not
   * actually being deployed/enabled, pass true so the badge reflects "saved but
   * inactive" instead of a green "Configured". Optional; does not affect the
   * Remove control, which still keys off isConfigured (#1863).
   */
  configuredButInactive?: boolean;
  saving: boolean;
  /**
   * When true, the Save button is disabled independent of the
   * saving state — used by tabs with client-side validation (e.g. an invalid
   * library targeting row) to block a save the server would 400 on anyway.
   */
  saveDisabled?: boolean;
  /** data-testid for the Save button, for tabs whose tests or E2E need to target it. */
  saveTestId?: string;
  error?: string;
  /** May be async; the shell reveals any validation error once it settles. */
  onSave: () => void | Promise<unknown>;
  /** Called at every edit the shell sees (the ones that make the tab unsaved). */
  onEdit?: () => void;
  onRemove?: () => void;
  /** True when this tab is showing inherited settings from a parent policy */
  isInherited?: boolean;
  /**
   * An inherited tab the user unlocked with Change for this policy
   * (useChangeForPolicy): the form is live and Save creates this policy's own
   * link. Nothing is written until Save.
   */
  unlocked?: boolean;
  /** Change for this policy. Writes nothing; offered only with this. */
  onUnlock?: () => void;
  /** Called when user clicks "Reset to parent" on an overridden tab */
  onRevert?: () => void;
  children: ReactNode;
};
export default function FeatureTabShell({
  featureType,
  title,
  description,
  icon,
  isConfigured,
  configuredButInactive,
  saving,
  saveDisabled,
  saveTestId,
  error,
  onSave,
  onEdit,
  onRemove,
  isInherited,
  unlocked,
  onUnlock,
  onRevert,
  children,
}: FeatureTabShellProps) {
  useTranslation("policies");
  // A read-only viewer (#12469) gets the form disabled and no footer action:
  // Save, Remove, Reset and Change for this policy are not rendered at all.
  const readOnly = useFeatureReadOnly();
  // An inherited feature shows the parent's values, locked, until Change for
  // this policy unlocks it (#12470).
  const locked = !!isInherited && !unlocked;
  // What a save, a Remove or a Reset changes on devices (#12470). Without the
  // page's facts (or before the reach read answers) no count is claimed.
  const policyInfo = useFeaturePolicy();
  const reachValue = saveReach(policyInfo?.reach ?? null);
  const reachKnown = !!policyInfo?.reach?.reach;
  // A feature that runs something runs on the admitted devices of a reviewed
  // group and on none of a refused one: say so here, and count those.
  const featureExecution = useContext(FeatureExecutionContext);
  const executes = !!featureExecution && isExecutionGatedFeatureType(featureExecution.featureType);
  const narrowedGroups = (executes && featureExecution.execution?.groups) || NO_GROUPS;
  const allRun = !!featureExecution && [featureExecution.featureType, ...featureExecution.featureTypesOn].every(onlyRuns);
  const verdicts = useGroupExecutionVerdicts(narrowedGroups.map((group) => group.id), { enabled: narrowedGroups.length > 0 });
  const executionNotices = narrowedGroups.flatMap((group): ExecutionNotice[] => {
    const verdict = verdicts.verdictFor(group.id);
    if (!featureExecution || !verdict) return [];
    if (verdict.execution.source === "admissions") {
      return onlyRuns(featureExecution.featureType) ? [{ group, verdict, context: "execution" }] : [];
    }
    // Refused: worded for the open feature, which skips the group or only restricts through it.
    return verdict.execution.source === "refused"
      ? [{ group, verdict: { ...verdict, policyEffect: { applies: [], skips: [featureExecution.featureType] } }, context: "policy" }]
      : [];
  });
  const executionNoticeId = useId();
  // No answer came to the save: the button waits until a read shows what is stored.
  const saveView = useContext(FeatureSaveViewContext);
  const waiting = !!saveView?.lost.state;
  const working = saving && saveView?.lost.state !== "failed";
  const waitingId = useId();
  const saveRef = useRef<HTMLButtonElement>(null);
  const nothingSent = !!saveView?.nothingSent;
  const takeFocus = saveView?.takeFocus;
  const deviceImpact = (action: "remove" | "revert"): string | null => {
    if (!reachKnown) return null;
    if (!reachValue) return i18n.t("policies:configurationPolicies.featureTabs.featureTabShell.impactNoDeviceNow");
    const devices = deviceCountPhrase(reachValue.devices, reachValue.partial);
    if (reachValue.kind === "reaches") {
      if (action === "remove") return i18n.t("policies:configurationPolicies.featureTabs.featureTabShell.removeImpactReaches", { devices, feature: title });
      return i18n.t("policies:configurationPolicies.featureTabs.featureTabShell.resetImpactReaches", { devices, feature: title });
    }
    const policies = policyCountPhrase(reachValue.policies);
    if (action === "remove") return i18n.t("policies:configurationPolicies.featureTabs.featureTabShell.removeImpactInUse", { policies, devices, feature: title });
    return i18n.t("policies:configurationPolicies.featureTabs.featureTabShell.resetImpactInUse", { policies, devices, feature: title });
  };
  const confirmMessage = (base: string, action: "remove" | "revert"): ReactNode => {
    const impact = deviceImpact(action);
    return impact ? (
      <>
        {base} <span data-testid="feature-tab-confirm-impact">{impact}</span>
      </>
    ) : (
      base
    );
  };
  // #5314: Reset to parent and Remove both fire an irreversible
  // DELETE .../features/:id that destroys this policy's override. The shell
  // renders the footer for every feature tab, so guarding here covers all of
  // them at once rather than per-tab.
  const [pendingAction, setPendingAction] = useState<"revert" | "remove" | null>(
    null,
  );
  // #11554: a Save that is blocked by validation used to be a silent no-op when
  // the error sat far above the footer. After every Save click settles we look
  // for the first inline field error (else the banner), scroll it into view and
  // move focus there, and echo the reason next to the Save button.
  const bodyRef = useRef<HTMLDivElement>(null);
  const bannerRef = useRef<HTMLDivElement>(null);
  const [revealTick, setRevealTick] = useState(0);
  const [blockedHint, setBlockedHint] = useState<string | null>(null);

  const [thrownMessage, setThrownMessage] = useState<string | null>(null);
  const awaitingSettle = useRef(false);

  // D16 (#12469): unsaved changes. The feature is dirty after any of:
  // - a bubbling native input/change event in the body;
  // - a click on a button in the body (a toggle, an Add/Remove row, a
  //   segmented choice), unless it is a disclosure (aria-expanded), opens a
  //   popup (aria-haspopup), or sits inside [data-feature-dirty-ignore] (a
  //   status panel, a Test or Refresh action);
  // - useFeatureDirty().markDirty(), for a picker or drag that emits neither.
  // Native listeners (not React's onChange) so a portaled sub-form that saves
  // on its own (a ring or destination editor dialog) does not count.
  // Only a Save that really sent a request (`saving` went true), settled with
  // no field error, banner or throw, and saw no edit after the click clears it.
  const reportDirty = useContext(FeatureDirtyReporterContext);
  const [dirty, setDirty] = useState(false);
  const editSeq = useRef(0);
  const onEditRef = useRef(onEdit);
  onEditRef.current = onEdit;
  const noteEdit = useCallback(() => {
    editSeq.current += 1;
    setDirty(true);
    onEditRef.current?.();
  }, []);
  const saveRun = useRef({ editSeqAtClick: 0, sentRequest: false, threw: false });
  const markDirty = noteEdit;
  const dirtyApi = useMemo(() => ({ markDirty }), [markDirty]);
  useEffect(() => {
    reportDirty(dirty);
  }, [dirty, reportDirty]);
  useEffect(() => () => reportDirty(false), [reportDirty]);
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const onEdit = (e: Event) => {
      if ((e.target as Element | null)?.closest?.("[data-feature-dirty-ignore]")) return;
      noteEdit();
    };
    const onClick = (e: MouseEvent) => {
      const control = (e.target as Element | null)?.closest?.(
        'button, [role="switch"], [role="checkbox"], [role="radio"], [role="option"], [aria-pressed]',
      );
      if (!control || !body.contains(control)) return;
      if (control.matches(":disabled, [aria-expanded], [aria-haspopup]")) return;
      if (control.closest("[data-feature-dirty-ignore]")) return;
      noteEdit();
    };
    body.addEventListener("input", onEdit);
    body.addEventListener("change", onEdit);
    body.addEventListener("click", onClick);
    return () => {
      body.removeEventListener("input", onEdit);
      body.removeEventListener("change", onEdit);
      body.removeEventListener("click", onClick);
    };
  }, [noteEdit]);

  // The dialog or the notice of a save took the focus with it. Before the reveal below, which goes on to an error.
  const waited = useRef(false);
  useEffect(() => {
    if (waiting) waited.current = true;
    if (saving) return;
    const lostFocus = waited.current && document.activeElement === document.body;
    waited.current = false;
    if (takeFocus?.() || lostFocus) saveRef.current?.focus();
  }, [saving, waiting, takeFocus]);

  const handleSaveClick = async () => {
    awaitingSettle.current = true;
    saveRun.current = { editSeqAtClick: editSeq.current, sentRequest: false, threw: false };
    setBlockedHint(null);
    setThrownMessage(null);
    try {
      const result = onSave();
      if (result && typeof (result as Promise<unknown>).then === "function") {
        await result;
      } else {
        // Tabs that wrap their async persist in `() => void persist()` give us
        // nothing to await: let a synchronous validation failure render, and
        // reveal again below when `saving` settles.
        await new Promise((r) => setTimeout(r, 0));
      }
    } catch (err) {
      // A throwing tab save must not be a mute click either.
      console.error("[FeatureTabShell] save failed", err);
      saveRun.current.threw = true;
      setThrownMessage(err instanceof Error ? err.message : "");
    } finally {
      setRevealTick((t) => t + 1);
    }
  };

  // Void-returning tabs: reveal once the in-flight save settles.
  useEffect(() => {
    if (saving) {
      setBlockedHint(null);
      if (awaitingSettle.current) saveRun.current.sentRequest = true;
    } else if (awaitingSettle.current) {
      setRevealTick((t) => t + 1);
    }
  }, [saving]);

  // Drop the hint once whatever it described is gone (field fixed, banner cleared).
  useEffect(() => {
    if (blockedHint === null) return;
    const stillInvalid =
      !!bodyRef.current?.querySelector("[data-field-error]") || !!bannerRef.current;
    if (!stillInvalid) setBlockedHint(null);
  });

  useEffect(() => {
    if (revealTick === 0) return;
    if (!saving) awaitingSettle.current = false;
    const fieldError = bodyRef.current?.querySelector<HTMLElement>("[data-field-error]");
    const banner = bannerRef.current;
    const target = fieldError ?? banner;
    if (!target) {
      setBlockedHint(null);
      // A save that sent a request and settled with nothing wrong: the form
      // matches what is saved. Not while it is still in flight (a
      // void-returning tab reveals once before `saving` settles), not after a
      // throw, not when the tab refused before sending (a validation return
      // with no marked error), and not when an edit arrived after the click.
      const run = saveRun.current;
      if (!saving && run.sentRequest && !nothingSent && !run.threw && editSeq.current === run.editSeqAtClick) {
        setDirty(false);
      }
      return;
    }
    setBlockedHint(
      fieldError?.textContent?.trim() || banner?.textContent?.trim() || "",
    );
    let focusTarget: HTMLElement = target;
    if (fieldError && bodyRef.current) {
      // The control the message belongs to: the last focusable element that
      // precedes the message in document order.
      const focusables = Array.from(
        bodyRef.current.querySelectorAll<HTMLElement>(
          "input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])",
        ),
      ).filter(
        (el) =>
          !!(fieldError.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING),
      );
      // Prefer a text-entry control (a path input beats its "Add" button).
      const fields = focusables.filter((el) => el.tagName !== "BUTTON");
      focusTarget =
        fields[fields.length - 1] ?? focusables[focusables.length - 1] ?? fieldError;
    }
    if (!focusTarget.hasAttribute("tabindex") && !/^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(focusTarget.tagName)) {
      focusTarget.setAttribute("tabindex", "-1");
    }
    scrollWithinNearest(focusTarget, { block: 'center', behavior: 'smooth' });
    focusTarget.focus({ preventScroll: true });
    // Only re-run per Save click, not on every error text change.
  }, [revealTick]);

  const savedInactive = !isInherited && isConfigured && !!configuredButInactive;
  // The rail's words (plan D7, #12469): Set here, From parent, Not set.
  const badgeText = isInherited
    ? featureStateLabel("from_parent")
    : savedInactive
      ? i18n.t("policies:configurationPolicies.featureTabs.featureTabShell.badgeSavedNotDeployed")
      : isConfigured
        ? featureStateLabel("set_here")
        : featureStateLabel("not_set");
  const badgeClass = isInherited
    ? "border-primary/40 bg-primary/15 text-primary-ink"
    : savedInactive
      ? "border-warning/40 bg-warning/15 text-warning-ink"
      : isConfigured
        ? "border-success/40 bg-success/15 text-success-ink"
        : "border-muted bg-muted/50 text-muted-foreground";
  return (
    <div className="space-y-6">
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        {/* Header */}
        {/* One row from `sm` up: a long description would otherwise push the state below it on every window. */}
        <div className="flex flex-wrap items-center justify-between gap-3 sm:flex-nowrap">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border bg-muted/50">
              {icon}
            </div>
            <div>
              <h2 className="text-lg font-semibold">
                {title}
                {featureType && POLICY_FEATURE_MATURITY[featureType] && (
                  <> <MaturityBadge feature={POLICY_FEATURE_MATURITY[featureType]} /></>
                )}
              </h2>
              <p className="text-sm text-muted-foreground">{description}</p>
              {isInherited && policyInfo?.parent && (
                <p data-testid="feature-tab-from-parent" className="mt-1 text-sm text-muted-foreground">
                  {i18n.t(
                    "policies:configurationPolicies.featureTabs.featureTabShell.fromParentPolicy",
                    { policy: policyInfo.parent.name },
                  )}
                  {policyInfo.parent.href && (
                    <>
                      {" · "}
                      <a
                        href={policyInfo.parent.href}
                        className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
                      >
                        {i18n.t("policies:configurationPolicies.featureTabs.featureTabShell.openParent")}
                      </a>
                    </>
                  )}
                </p>
              )}
            </div>
          </div>
          <span
            className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium ${badgeClass}`}
          >
            {badgeText}
          </span>
        </div>

        {/* Error banner */}
        {error && (
          <div
            ref={bannerRef}
            data-testid="feature-tab-error"
            role="alert"
            tabIndex={-1}
            className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink"
          >
            {error}
          </div>
        )}

        {/* Inline settings form */}
        <div
          ref={bodyRef}
          className={`mt-6 ${locked ? "opacity-60 pointer-events-none" : ""}`}
        >
          <fieldset disabled={readOnly || locked || waiting} aria-describedby={readOnly ? "config-policy-read-only" : undefined} className="min-w-0">
            <FeatureDirtyContext.Provider value={dirtyApi}>{children}</FeatureDirtyContext.Provider>
          </fieldset>
        </div>

        {executionNotices.length > 0 && (
          <div id={executionNoticeId} data-testid="feature-tab-execution" className="mt-6 space-y-1">
            {executionNotices.map(({ group, verdict, context }) => (
              <GroupExecutionNotice key={group.id} context={context} groupName={group.name} verdict={verdict} filtered={group.filtered} />
            ))}
          </div>
        )}

        {saveView && <LostAnswerNotice id={waitingId} lost={saveView.lost} className="mt-6" />}

        {/* Footer */}
        {!readOnly && (
        <div data-testid="feature-tab-footer" className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t pt-4">
          <div>
            {locked && onUnlock && (
              <button
                type="button"
                data-testid="feature-tab-change-for-policy"
                onClick={onUnlock}
                className="inline-flex items-center gap-2 rounded-md border border-primary/40 px-3 py-2 text-sm font-medium text-primary transition hover:bg-primary/10 disabled:opacity-50"
              >
                <PenLine className="h-4 w-4" />
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.featureTabShell.unlockAction",
                )}
              </button>
            )}
            {isInherited && !locked && (
              <p
                data-testid="feature-tab-changing-hint"
                className="max-w-xs text-sm text-muted-foreground"
              >
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.featureTabShell.unlockedHint",
                )}
              </p>
            )}
            {!isInherited && onRevert && (
              <button
                type="button"
                onClick={() => setPendingAction("revert")}
                disabled={saving}
                className="inline-flex items-center gap-2 rounded-md border border-primary/40 px-3 py-2 text-sm font-medium text-primary-ink transition hover:bg-primary/10 disabled:opacity-50"
              >
                <RotateCcw className="h-4 w-4" />
                {i18n.t(
                  "policies:configurationPolicies.featureTabs.featureTabShell.revertToParent",
                )}
              </button>
            )}
            {!isInherited && !onRevert && isConfigured && onRemove && (
              <button
                type="button"
                onClick={() => setPendingAction("remove")}
                disabled={saving}
                className="inline-flex items-center gap-2 rounded-md border border-destructive/40 px-3 py-2 text-sm font-medium text-destructive transition hover:bg-destructive/10 disabled:opacity-50"
              >
                <Trash2 className="h-4 w-4" />
                {i18n.t("common:actions.remove")}
              </button>
            )}
          </div>
          {!locked && (
            <StateRegion label={title} className="flex flex-wrap items-center justify-end gap-3">
            {policyInfo?.onReadReachAgain && (
              <ReadFailed
                message={i18n.t("policies:configurationPolicies.reachLine.notRead")}
                onRetry={policyInfo.onReadReachAgain}
                testId="feature-tab-reach-failed"
              />
            )}
            {(blockedHint ?? thrownMessage) !== null && !saving && !(error && error === saveView?.saidOnce) && (
              <p
                data-testid="save-blocked-hint"
                role="status"
                className="max-w-md text-right text-sm text-destructive"
              >
                {(blockedHint ?? thrownMessage)
                  ? i18n.t(
                      "policies:configurationPolicies.featureTabs.featureTabShell.notSaved",
                      { reason: blockedHint ?? thrownMessage },
                    )
                  : i18n.t(
                      "policies:configurationPolicies.featureTabs.featureTabShell.saveBlocked",
                    )}
              </p>
            )}
            <button
              type="button"
              data-testid={saveTestId}
              ref={saveRef}
              onClick={waiting ? undefined : () => void handleSaveClick()}
              disabled={!waiting && (saving || saveDisabled)}
              aria-disabled={waiting || undefined}
              aria-describedby={[executionNotices.length > 0 && executionNoticeId, waiting && waitingId].filter(Boolean).join(" ") || undefined}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            >
              {working && <Loader2 className="h-4 w-4 animate-spin" />}
              {working
                ? i18n.t(
                    "policies:configurationPolicies.featureTabs.featureTabShell.saving",
                  )
                : reachValue
                  ? i18n.t(
                      "policies:configurationPolicies.featureTabs.featureTabShell.saveWithReach",
                      { reach: saveReachPhrase(reachValue, policyInfo?.reach ?? null, allRun ? featureExecution.execution : null) },
                    )
                  : i18n.t("common:actions.save")}
            </button>
            </StateRegion>
          )}
        </div>
        )}
      </div>

      <ConfirmDialog
        open={pendingAction === "revert"}
        onClose={() => setPendingAction(null)}
        onConfirm={() => {
          setPendingAction(null);
          // Reverting discards this feature's edits on purpose.
          setDirty(false);
          onRevert?.();
        }}
        title={i18n.t(
          "policies:configurationPolicies.featureTabs.featureTabShell.revertConfirmTitle",
        )}
        message={confirmMessage(
          i18n.t(
            "policies:configurationPolicies.featureTabs.featureTabShell.revertConfirmMessage",
            { feature: title },
          ),
          "revert",
        )}
        confirmLabel={i18n.t(
          "policies:configurationPolicies.featureTabs.featureTabShell.revertToParent",
        )}
        confirmTestId="feature-tab-revert-confirm"
      />

      <ConfirmDialog
        open={pendingAction === "remove"}
        onClose={() => setPendingAction(null)}
        onConfirm={() => {
          setPendingAction(null);
          // Removing discards this feature's edits on purpose.
          setDirty(false);
          onRemove?.();
        }}
        title={i18n.t(
          "policies:configurationPolicies.featureTabs.featureTabShell.removeConfirmTitle",
        )}
        message={confirmMessage(
          i18n.t(
            "policies:configurationPolicies.featureTabs.featureTabShell.removeConfirmMessage",
            { feature: title },
          ),
          "remove",
        )}
        confirmLabel={i18n.t("common:actions.remove")}
        confirmTestId="feature-tab-remove-confirm"
      />
    </div>
  );
}
