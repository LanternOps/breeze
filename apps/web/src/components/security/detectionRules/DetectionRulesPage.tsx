import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Plus } from "lucide-react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useHashState } from "@/lib/useHashState";
import { usePageHistory } from "@/lib/usePageHistory";
import { usePermissions } from "@/lib/permissions";
import { useCloseWhenSiteLimited, useSiteLimit } from "@/lib/siteLimit";
import { useOrgScope } from "@/hooks/useOrgScope";
import { errorKindOf, type LoadErrorKind } from "@/lib/httpError";
import { friendlyFetchError } from "@/lib/utils";
import AccessDenied from "../../shared/AccessDenied";
import SiteLimitNotice from "../../shared/SiteLimitNotice";
import { LoadingState } from "../../shared/states";
import { UnsavedFormsContext, useUnsavedForms } from "../../settings/unsavedForms";
import SecurityPageHeader from "../SecurityPageHeader";
import RuleSetList from "./RuleSetList";
import RuleSetEditor, { type EditorTab } from "./RuleSetEditor";
import CreateRuleSetForm from "./CreateRuleSetForm";
import { listRuleSets, type YaraRuleSetSummary } from "./ruleSetsApi";

type Selection = { setId: string; tab: EditorTab } | null;

/**
 * Hash format: empty = list; `#<key>=<value>[&…]` = the list with its search,
 * filter, sort and page (`shared/list`); `#<setId>` = that set's rules;
 * `#<setId>/import` and `#<setId>/test` = the editor's import and test tabs.
 */
export function parseDetectionRulesHash(hash: string): Selection | undefined {
  // The list's keys can follow a set; an address that begins with one is the list's own.
  const first = hash.split("&")[0]!;
  if (!first || first.includes("=")) return undefined;
  const [setId, tab, ...rest] = first.split("/");
  if (!setId || rest.length > 0) return undefined;
  if (tab === undefined) return { setId, tab: "rules" };
  if (tab === "import" || tab === "test") return { setId, tab };
  return undefined;
}

export function detectionRulesHash(sel: Selection): string {
  if (!sel) return "";
  return sel.tab === "rules" ? sel.setId : `${sel.setId}/${sel.tab}`;
}

export default function DetectionRulesPage() {
  usePageHistory();
  const { t } = useTranslation("security");
  const permitted = usePermissions().can("devices", "write");
  const siteLimited = useSiteLimit() === "limited" && permitted;
  const mayWrite = permitted && !siteLimited;
  const { status: scopeStatus, orgId: selectedOrgId } = useOrgScope();
  const [selection, setSelection] = useHashState<Selection>(null, parseDetectionRulesHash);
  // The list writes its order and page size into the address, so it waits until the
  // address was read: it can name a set, and the first render does not know it.
  const [addressRead, setAddressRead] = useState(false);
  useEffect(() => setAddressRead(true), []);
  const [sets, setSets] = useState<YaraRuleSetSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorKind, setErrorKind] = useState<LoadErrorKind>("none");
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [error, setError] = useState<unknown>();
  const [creating, setCreating] = useState(false);
  useCloseWhenSiteLimited(siteLimited, creating, () => setCreating(false));

  // Only the newest read may fill the list.
  const readSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++readSeq.current;
    setLoading(true);
    try {
      const rows = await listRuleSets();
      if (seq !== readSeq.current) return;
      setSets(rows);
      setErrorKind("none");
      setError(undefined);
    } catch (err) {
      if (seq !== readSeq.current) return;
      console.error("[DetectionRulesPage] list:", err);
      const kind = errorKindOf(err);
      setErrorKind(kind);
      if (kind === "other") setError(err);
    } finally {
      if (seq === readSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setSets([]);
    setErrorKind("none");
    void load();
  }, [load, selectedOrgId]);

  // The answer holds the sets of every organization the person can reach. With one
  // selected: its own, and those that reach it (for all organizations, built-in).
  // Until the selection is known, nobody knows whose sets to show.
  const selectionKnown = scopeStatus !== "loading";
  const listed = useMemo(() => {
    if (!selectionKnown) return [];
    return selectedOrgId === null ? sets : sets.filter((set) => set.orgId === null || set.orgId === selectedOrgId);
  }, [sets, selectedOrgId, selectionKnown]);

  // The list's own address (search, filter, sort) when a set was last opened, in whatever way: the way back.
  const listHash = useRef("");
  useEffect(() => {
    const onHashChange = (event: HashChangeEvent) => {
      const left = new URL(event.oldURL).hash;
      if (!parseDetectionRulesHash(left.slice(1))) listHash.current = left;
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  // A new set that was given up for another view does not wait in the list.
  const setIsOpen = selection !== null;
  useEffect(() => {
    if (setIsOpen) setCreating(false);
  }, [setIsOpen]);
  const select = useCallback(
    (next: Selection) => {
      // The view first: a form that was just saved is gone before the address change is checked for unsaved ones.
      flushSync(() => setSelection(next));
      window.location.hash = next ? detectionRulesHash(next) : listHash.current;
    },
    [setSelection],
  );

  // A rule, a list of indicators or a new set asks before another view drops it.
  const { register, leaveView, leaveViewDialog } = useUnsavedForms({
    view: detectionRulesHash(selection),
    viewOf: (hash) => detectionRulesHash(parseDetectionRulesHash(hash) ?? null),
  });

  const header = (
    <>
      <SecurityPageHeader title={t("detectionRules.title")} subtitle={t("detectionRules.subtitle")} />
      {siteLimited && errorKind !== "denied" && <SiteLimitNotice about="ruleSets" />}
    </>
  );

  if (errorKind === "denied") {
    return (
      <div className="space-y-6">
        {header}
        <AccessDenied testId="detection-rules-denied" />
      </div>
    );
  }

  if (selection) {
    return (
      <UnsavedFormsContext.Provider value={register}>
      <div className="space-y-6">
        {header}
        <button
          type="button"
          data-testid="rule-set-back"
          onClick={() => leaveView(() => select(null))}
          className="inline-flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t("detectionRules.back")}
        </button>
        <RuleSetEditor
          key={selection.setId}
          setId={selection.setId}
          tab={selection.tab}
          onTabChange={(tab) => {
            if (tab !== selection.tab) leaveView(() => select({ setId: selection.setId, tab }));
          }}
          onImported={() => select({ setId: selection.setId, tab: "rules" })}
          onChanged={() => void load()}
          onDeleted={() => {
            select(null);
            void load();
          }}
        />
      </div>
      {leaveViewDialog}
      </UnsavedFormsContext.Provider>
    );
  }

  const newRuleSet = (testId: string) => (
    <button
      type="button"
      data-testid={testId}
      onClick={() => setCreating(true)}
      className="inline-flex shrink-0 items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
    >
      <Plus className="h-4 w-4" />
      {t("detectionRules.newRuleSet")}
    </button>
  );

  return (
    <UnsavedFormsContext.Provider value={register}>
    <div className="space-y-6">
      {header}
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{t("detectionRules.listHelp")}</p>
        {mayWrite && newRuleSet("rule-set-new")}
      </div>

      {creating && mayWrite && (
        <CreateRuleSetForm
          onCancel={() => setCreating(false)}
          onLateCreated={() => void load()}
          onCreated={(created) => {
            setCreating(false);
            void load();
            select({ setId: created.id, tab: "rules" });
          }}
        />
      )}

      {addressRead ? (
        <RuleSetList
          sets={listed}
          loading={loading || !selectionKnown}
          error={errorKind === "other" ? { kind: "network", message: error === undefined ? t("detectionRules.loadFailed") : friendlyFetchError(error) } : null}
          onRetry={() => void load()}
          emptyAction={mayWrite && !creating && newRuleSet("rule-set-empty-new")}
        />
      ) : (
        <LoadingState layout="rows" columns={4} testId="detection-rules-loading" />
      )}
    </div>
    {leaveViewDialog}
    </UnsavedFormsContext.Provider>
  );
}
