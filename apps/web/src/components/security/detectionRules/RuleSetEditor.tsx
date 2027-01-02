import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { errorKindOf, HttpError, type LoadErrorKind } from "@/lib/httpError";
import { ActionError } from "@/lib/runAction";
import { friendlyFetchError } from "@/lib/utils";
import { usePermissions } from "@/lib/permissions";
import { useCloseWhenSiteLimited, useSiteLimit } from "@/lib/siteLimit";
import { useAuthStore } from "@/stores/auth";
import { useOpenAfterRead } from "../../settings/useOpenAfterRead";
import AccessDenied from "../../shared/AccessDenied";
import { NotFoundState } from "../../shared/states";
import { ConfirmDialog } from "../../shared/ConfirmDialog";
import { OverflowTabs, overflowPanelId, overflowTabId } from "../../shared/OverflowTabs";
import { showToast } from "../../shared/Toast";
import RuleSetBadges from "./RuleSetBadges";
import RuleSetDetailsForm from "./RuleSetDetailsForm";
import { useOwnerLabel } from "./RuleSetList";
import RuleSetRules from "./RuleSetRules";
import RuleEditorDialog from "./RuleEditorDialog";
import IocImportPanel from "./IocImportPanel";
import RuleTestPanel from "./RuleTestPanel";
import SweepDialog from "../sweeps/SweepDialog";
import {
  describePublishOutcome,
  formatPublishOutcome,
  publishSuccessMessage,
  ruleSetPatchSuccessMessage,
  staleBannerText,
  type PublishOutcome,
} from "./publishOutcome";
import {
  createRule,
  deleteRule,
  deleteRuleSet,
  getRuleSet,
  updateRule,
  updateRuleSet,
  type PublishCarryingBody,
  type RuleInput,
  type UpdateRuleSetInput,
  type YaraRuleRow,
  type YaraRuleSetDetail,
  type YaraRuleSetSummary,
} from "./ruleSetsApi";

export type EditorTab = "rules" | "import" | "test";

const TAB_TEST_ID = "rule-set-tab-";
/** The page renders one editor at a time, so a fixed id is unique. */
const SWEEP_DISABLED_REASON_ID = "rule-set-sweep-now-disabled-reason";

/** Standard caller catch (CLAUDE.md): 401 → auth redirect; ActionError → already toasted. */
function handleMutationError(err: unknown, fallback: string): void {
  if (err instanceof ActionError && err.status === 401) return;
  if (!(err instanceof ActionError)) showToast({ type: "error", message: fallback });
}

export default function RuleSetEditor({
  setId,
  tab,
  onTabChange,
  onImported,
  onChanged,
  onDeleted,
}: {
  setId: string;
  tab: EditorTab;
  /** Asked for by the person: what was typed asks first. */
  onTabChange: (tab: EditorTab) => void;
  /** The indicators were saved as rules. */
  onImported: () => void;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation("security");
  const ownerLabel = useOwnerLabel();
  const { can, permissions } = usePermissions();
  const mayWrite = can("devices", "write");
  const siteLimited = useSiteLimit() === "limited";
  const managesPartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide ?? true);
  const [set, setSet] = useState<YaraRuleSetDetail | null>(null);
  const [errorKind, setErrorKind] = useState<LoadErrorKind | "notFound">("none");
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [loadError, setLoadError] = useState<unknown>();
  const [lastOutcome, setLastOutcome] = useState<PublishOutcome | null>(null);
  const [dialogRule, setDialogRule] = useState<YaraRuleRow | null | undefined>(undefined);
  const [confirm, setConfirm] = useState<{ kind: "set" } | { kind: "rule"; rule: YaraRuleRow } | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sweeping, setSweeping] = useState(false);

  // The pencil goes while its form is open, and the button that closes the form goes with it.
  const pencilRef = useRef<HTMLButtonElement>(null);
  const formClosed = useRef(false);
  const closeDetails = () => {
    formClosed.current = true;
    setEditing(false);
  };
  useEffect(() => {
    const closed = formClosed.current;
    formClosed.current = false;
    if (editing || !closed) return;
    // Not from who went on to something else while it was saved.
    if (!document.activeElement || document.activeElement === document.body) pencilRef.current?.focus();
  }, [editing]);

  useCloseWhenSiteLimited(siteLimited, dialogRule !== undefined || confirm !== null || editing, () => {
    setDialogRule(undefined);
    setConfirm(null);
    setEditing(false);
  });

  // A failed RE-fetch (after a mutation) keeps the last known set on screen,
  // so it must say the view may be out of date instead of passing it off as
  // the server's current state.
  const loadedRef = useRef(false);
  const [refreshFailed, setRefreshFailed] = useState(false);

  // Only the newest read may change what is shown.
  const readSeq = useRef(0);
  // As last read: a click that waited for the read still holds the row from before it.
  const latestSet = useRef<YaraRuleSetDetail | null>(null);
  const { savedThenRead, openAfterRead } = useOpenAfterRead();
  /** False when it failed: the page says so. */
  const load = useCallback(async (): Promise<boolean> => {
    const seq = ++readSeq.current;
    try {
      const read = await getRuleSet(setId);
      if (seq !== readSeq.current) return true;
      latestSet.current = read;
      setSet(read);
      loadedRef.current = true;
      setErrorKind("none");
      setLoadError(undefined);
      setRefreshFailed(false);
      return true;
    } catch (err) {
      if (seq !== readSeq.current) return true;
      console.error("[RuleSetEditor] load:", err);
      // Deleted, or an address that names no set: also when it was on screen before.
      if (err instanceof HttpError && err.status === 404) {
        setErrorKind("notFound");
        return false;
      }
      if (loadedRef.current && errorKindOf(err) === "other") {
        setRefreshFailed(true);
        return false;
      }
      const kind = errorKindOf(err);
      setErrorKind(kind);
      if (kind === "other") setLoadError(err);
      return false;
    }
  }, [setId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Another tab was chosen, and the question about unsaved text was answered: the
  // form of the name closes. After an import nobody was asked, so it stays.
  const imported = useRef(false);
  useEffect(() => {
    if (!imported.current) setEditing(false);
    imported.current = false;
    // A window that still waits to open belongs to the tab that was left.
    openAfterRead(null, () => {});
  }, [tab, openAfterRead]);

  /**
   * After a mutation that may have republished: a warning outcome gets one
   * warning toast plus the persistent banner and per-rule errors; a success
   * outcome was already toasted. `savedId`: the rule, or the set for its name,
   * whose window opens again only after this read.
   */
  const applyOutcome = useCallback(
    async (outcome: PublishOutcome, savedId: string | null = null) => {
      if (outcome.tone === "warning") {
        const { message, detail } = formatPublishOutcome(outcome);
        showToast({ type: "warning", message, ...(detail ? { detail } : {}) });
        setLastOutcome(outcome);
      } else {
        setLastOutcome(null);
      }
      // Re-fetch so stale / currentVersion / stored compileError reflect the server.
      await savedThenRead(savedId, load());
      onChanged();
    },
    [load, onChanged, savedThenRead],
  );

  const afterRuleMutation = useCallback(
    (body: PublishCarryingBody, current: YaraRuleSetSummary, savedId: string | null = null) =>
      applyOutcome(describePublishOutcome(body?.publish, current, { expectPublish: true }), savedId),
    [applyOutcome],
  );

  if (errorKind === "denied") return <AccessDenied testId="rule-set-editor-denied" />;
  if (errorKind === "notFound") {
    return (
      <NotFoundState
        object={t("detectionRules.ruleSet")}
        homeHref="/security/detection-rules"
        homeLabel={t("detectionRules.back")}
        testId="rule-set-not-found"
      />
    );
  }
  if (!set) {
    return (
      <div data-testid="rule-set-editor" className="py-10">
        {errorKind === "other" ? (
          <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive-ink">
            <span>{friendlyFetchError(loadError)}</span>
            <button
              type="button"
              data-testid="rule-set-editor-retry"
              onClick={() => void load()}
              className="rounded-md border border-destructive/40 bg-background px-3 py-1 text-xs font-medium"
            >
              {t("common:actions.retry")}
            </button>
          </div>
        ) : (
          <div className="flex justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        )}
      </div>
    );
  }

  // Why the set cannot be changed, as the routes decide it; null when it can.
  const readOnlyReason = set.isBuiltin
    ? t("detectionRules.editor.readOnlyBuiltin")
    : !mayWrite
      ? t("detectionRules.editor.readOnlyPermission")
      : siteLimited
        ? "" // The notice of the page says it.
        : set.orgId === null && !managesPartnerWide
          ? t("detectionRules.editor.readOnlyPartnerWide")
          : null;
  const readOnly = readOnlyReason !== null;
  // Auto-quarantine moves files on devices: switching it on, and changing the rules it acts on, needs more.
  const mayExecute = can("devices", "execute");
  const mayChangeRules = !readOnly && (mayExecute || !set.autoQuarantine);
  const limitReason = readOnlyReason ?? (mayChangeRules ? null : t("detectionRules.editor.rulesNeedExecute"));
  const ruleSuccess = (body: unknown) => publishSuccessMessage(body, set);

  /** '' when the outcome is a warning: `applyOutcome` says that one. */
  const saySaved = (message: string) => {
    if (message) showToast({ type: "success", message });
  };

  /** `closeForm`: the patch comes from the form of the name, which closes before the message and the read. */
  const patchSet = async (patch: UpdateRuleSetInput, closeForm?: () => void) => {
    setBusy(true);
    try {
      const body = await updateRuleSet(set.id, patch, () => "");
      closeForm?.();
      saySaved(ruleSetPatchSuccessMessage(body));
      const enabled = body.data?.enabled ?? set.enabled;
      const read = applyOutcome(describePublishOutcome(body.publish, { enabled }), closeForm ? set.id : null);
      // A switch stays busy until it shows what was saved; the form is closed and holds nothing up.
      if (!closeForm) await read;
    } catch (err) {
      handleMutationError(err, t("common:states.error"));
    } finally {
      setBusy(false);
    }
  };

  const submitRule = async (input: RuleInput): Promise<void> => {
    try {
      let body: PublishCarryingBody;
      if (dialogRule) {
        const patch: Partial<RuleInput> = {};
        if (input.name !== dialogRule.name) patch.name = input.name;
        if (input.source !== dialogRule.source) patch.source = input.source;
        if (input.severity !== dialogRule.severity) patch.severity = input.severity;
        if (JSON.stringify(input.tags ?? []) !== JSON.stringify(dialogRule.tags)) patch.tags = input.tags;
        if (input.enabled !== dialogRule.enabled) patch.enabled = input.enabled;
        if (Object.keys(patch).length === 0) {
          setDialogRule(undefined);
          return;
        }
        body = await updateRule(dialogRule.id, patch, () => "");
      } else {
        body = await createRule(set.id, input, () => "");
      }
      setDialogRule(undefined);
      saySaved(ruleSuccess(body));
      void afterRuleMutation(body, set, dialogRule?.id ?? null);
    } catch (err) {
      handleMutationError(err, t("common:states.error"));
    }
  };

  const confirmDelete = async () => {
    if (!confirm) return;
    setBusy(true);
    try {
      if (confirm.kind === "set") {
        await deleteRuleSet(set.id);
        setConfirm(null);
        onDeleted();
        return;
      }
      const body = await deleteRule(confirm.rule.id, ruleSuccess);
      setConfirm(null);
      await afterRuleMutation(body, set);
    } catch (err) {
      handleMutationError(err, t("common:states.error"));
    } finally {
      setBusy(false);
    }
  };

  const banner =
    lastOutcome && lastOutcome.tone === "warning"
      ? formatPublishOutcome(lastOutcome)
      : set.stale
        ? { message: staleBannerText(set) }
        : null;

  // A sweep pins the published version: nothing to pin until the set is
  // published, and a disabled set is refused by the sweep routes.
  const sweepDisabledReason = !set.enabled
    ? t("sweeps.sweepNowDisabled")
    : set.publishedVersion <= 0
      ? t("sweeps.sweepNowUnpublished")
      : null;

  const tabs: EditorTab[] = ["rules", ...(mayChangeRules ? (["import"] as const) : []), ...(mayWrite ? (["test"] as const) : [])];
  // An address can name a tab that this person or this set does not have.
  const shownTab = tabs.includes(tab) ? tab : "rules";

  return (
    <div data-testid="rule-set-editor" className="space-y-5">
      <div className="rounded-lg border bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1 basis-80 space-y-1">
            {editing && !readOnly ? (
              <RuleSetDetailsForm
                set={set}
                busy={busy}
                onSave={(patch) => void patchSet(patch, closeDetails)}
                onClose={closeDetails}
              />
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-lg font-semibold">{set.name}</h3>
                <RuleSetBadges set={set} />
                {!readOnly && (
                  <button
                    ref={pencilRef}
                    type="button"
                    data-testid="rule-set-edit-details"
                    onClick={() => openAfterRead(set.id, () => setEditing(true))}
                    aria-label={t("detectionRules.editor.editDetails")}
                    title={t("detectionRules.editor.editDetails")}
                    className="rounded-md p-1 text-muted-foreground hover:bg-muted"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              {ownerLabel(set)} · {t("detectionRules.rulesLabel", { total: set.ruleCount })} ·{" "}
              {set.publishedVersion > 0
                ? t("detectionRules.editor.publishedVersion", { version: set.publishedVersion })
                : t("detectionRules.badges.unpublished")}
            </p>
            {!(editing && !readOnly) && set.description && (
              <p className="whitespace-pre-line break-words text-sm text-muted-foreground">{set.description}</p>
            )}
            {/* What a sweep or a scan with this set does; the switch says it to those who may use it. */}
            {readOnly && (
              <p className="text-xs text-muted-foreground">
                {set.autoQuarantine ? t("detectionRules.editor.autoQuarantineOn") : t("detectionRules.editor.autoQuarantineOff")}
              </p>
            )}
            {/* Not before the permissions are known. */}
            {(set.isBuiltin || permissions !== undefined) && limitReason && (
              <p data-testid="rule-set-readonly" className="text-xs text-muted-foreground">
                {limitReason}
              </p>
            )}
            {mayExecute && <div className="pt-1">
              <button
                type="button"
                data-testid="rule-set-sweep-now"
                disabled={sweepDisabledReason !== null}
                aria-describedby={sweepDisabledReason ? SWEEP_DISABLED_REASON_ID : undefined}
                onClick={() => openAfterRead(null, () => setSweeping(true))}
                className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t("sweeps.sweepNow")}
              </button>
              {/* Visible, not a hover-only title: keyboard and touch users never see a disabled button's tooltip. */}
              {sweepDisabledReason && (
                <p
                  id={SWEEP_DISABLED_REASON_ID}
                  data-testid="rule-set-sweep-now-disabled-reason"
                  className="mt-1 text-xs text-muted-foreground"
                >
                  {sweepDisabledReason}
                </p>
              )}
            </div>}
          </div>
          {!readOnly && (
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm">
                <input
                  type="checkbox"
                  data-testid="rule-set-toggle-enabled"
                  checked={set.enabled}
                  disabled={busy}
                  onChange={() => void patchSet({ enabled: !set.enabled })}
                />
                {t("detectionRules.editor.enabled")}
              </label>
              <label
                className="flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm"
              >
                <input
                  type="checkbox"
                  data-testid="rule-set-toggle-auto-quarantine"
                  checked={set.autoQuarantine}
                  aria-describedby="rule-set-auto-quarantine-help"
                  disabled={busy || (!set.autoQuarantine && !mayExecute)}
                  onChange={() => void patchSet({ autoQuarantine: !set.autoQuarantine })}
                />
                {t("detectionRules.editor.autoQuarantine")}
              </label>
              <button
                type="button"
                data-testid="rule-set-delete"
                onClick={() => openAfterRead(null, () => setConfirm({ kind: "set" }))}
                className="inline-flex items-center gap-1 rounded-md border border-destructive/40 px-3 py-1.5 text-sm text-destructive hover:bg-destructive/10"
              >
                <Trash2 className="h-4 w-4" />
                {t("detectionRules.editor.deleteSet")}
              </button>
              <p id="rule-set-auto-quarantine-help" className="basis-full text-xs text-muted-foreground">
                {t("detectionRules.editor.autoQuarantine")}: {t("detectionRules.editor.autoQuarantineHelp")}
                {!set.autoQuarantine && !mayExecute && <> {t("detectionRules.errors.autoQuarantineExecuteRequired")}</>}
              </p>
            </div>
          )}
        </div>
      </div>

      {refreshFailed && (
        <div
          data-testid="rule-set-refresh-error"
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive-ink"
        >
          <span>{t("detectionRules.editor.refreshFailed")}</span>
          <button
            type="button"
            data-testid="rule-set-refresh-retry"
            onClick={() => void savedThenRead(null, load())}
            className="rounded-md border border-destructive/40 bg-background px-3 py-1 text-xs font-medium"
          >
            {t("common:actions.retry")}
          </button>
        </div>
      )}

      {banner && (
        <div
          data-testid="rule-set-publish-banner"
          role="status"
          className="flex gap-3 rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-warning-ink"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-1">
            <p>{banner.message}</p>
            {banner.detail && <p className="text-xs">{banner.detail}</p>}
            {lastOutcome && lastOutcome.setErrors.length > 0 && (
              <ul className="list-disc pl-4 text-xs" data-testid="rule-set-errors">
                {lastOutcome.setErrors.map((m, i) => (
                  <li key={i}>{m}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <OverflowTabs
        tabs={tabs.map((id) => ({ id, label: t(/* i18n-dynamic */ `detectionRules.editor.tabs.${id}`), icon: null }))}
        activeTab={shownTab}
        onTabChange={(id) => onTabChange(id as EditorTab)}
        testIdPrefix={TAB_TEST_ID}
        mobileMode="scroll"
        ariaLabel={set.name}
      />

      <div role="tabpanel" id={overflowPanelId(shownTab, TAB_TEST_ID)} aria-labelledby={overflowTabId(shownTab, TAB_TEST_ID)}>
        {shownTab === "rules" && (
          <div className="space-y-3">
            {mayChangeRules && (
              <div className="flex justify-end">
                <button
                  type="button"
                  data-testid="rule-add"
                  onClick={() => openAfterRead(null, () => setDialogRule(null))}
                  className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
                >
                  <Plus className="h-4 w-4" />
                  {t("detectionRules.editor.addRule")}
                </button>
              </div>
            )}
            <RuleSetRules
              rules={set.rules}
              readOnly={!mayChangeRules}
              lastRuleErrors={lastOutcome?.ruleErrors ?? null}
              onEdit={(rule) =>
                openAfterRead(rule.id, () => {
                  const read = latestSet.current?.rules.find((r) => r.id === rule.id);
                  if (read) setDialogRule(read);
                })
              }
              onDelete={(rule) => openAfterRead(null, () => setConfirm({ kind: "rule", rule }))}
            />
          </div>
        )}

        {shownTab === "import" && (
          <IocImportPanel
            set={set}
            onLateImported={(body) => void afterRuleMutation(body, set)}
            onImported={(body) => {
              imported.current = true;
              onImported();
              void afterRuleMutation(body, set);
            }}
          />
        )}

        {shownTab === "test" && <RuleTestPanel setId={set.id} />}
      </div>

      {sweeping && (
        <SweepDialog prefill={{ ruleSetIds: [set.id], ruleSetNames: [set.name] }} onClose={() => setSweeping(false)} />
      )}

      {!siteLimited && dialogRule !== undefined && (
        <RuleEditorDialog rule={dialogRule} onClose={() => setDialogRule(undefined)} onSubmit={submitRule} />
      )}

      <ConfirmDialog
        open={!siteLimited && confirm !== null}
        onClose={() => setConfirm(null)}
        onConfirm={() => void confirmDelete()}
        isLoading={busy}
        title={confirm?.kind === "set" ? t("detectionRules.editor.deleteSetTitle") : t("detectionRules.editor.deleteRuleTitle")}
        message={
          confirm?.kind === "set" ? t("detectionRules.editor.deleteSetMessage") : t("detectionRules.editor.deleteRuleMessage")
        }
        confirmLabel={t("common:actions.delete")}
        confirmTestId="rule-set-confirm-delete"
      />
    </div>
  );
}
