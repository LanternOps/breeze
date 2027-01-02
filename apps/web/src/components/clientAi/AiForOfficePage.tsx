import { useCallback, useEffect, useRef, useState } from "react";
import { usePageHistory } from "@/lib/usePageHistory";
import { Loader2 } from "lucide-react";
import { useHashState } from "@/lib/useHashState";
import { usePermissions } from "@/lib/permissions";
import MaturityBadge from "@/components/shared/MaturityBadge";
import { ConfirmDialog } from "@/components/shared/ConfirmDialog";
import { PageHeader } from "@/components/shared/PageHeader";
import OrgsTab from "./OrgsTab";
import PolicyEditor from "./PolicyEditor";
import SessionsTab from "./SessionsTab";
import UsageTab from "./UsageTab";
import TemplatesTab from "./TemplatesTab";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";

/**
 * AI for Office — MSP admin surface shell (spec §9). Tab state lives in
 * window.location.hash (#orgs default, #sessions, #usage, #templates,
 * #sessions/<sessionId>, #policy/<orgId>) per the DeviceDetails.tsx hash-tab convention — never
 * query params. Deep links and reloads land on the right tab.
 *
 * The Templates tab is shown only to holders of client_ai_templates:read
 * (UX only; the API enforces the same permission). A #templates deep link
 * shows a spinner while permissions load, and once they are known to lack
 * the grant it falls back to #orgs (the URL is rewritten to match).
 */

const SIMPLE_TABS = ["orgs", "sessions", "usage", "templates"] as const;
type SimpleTab = (typeof SIMPLE_TABS)[number];

/** `session`: the open session, as the address spells it. The sessions tab reads it from there itself. */
export type TabState = { tab: SimpleTab; session?: string } | { tab: "policy"; orgId: string };

// Pure parser (leading `#` already stripped by useHashState) so it is
// SSR-safe — the hash is adopted post-mount by the hook (#2421).
// The list of a tab keeps its keys behind the tab (`#orgs&orgs.sort=…`).
export function getStateFromHash(fullHash: string): TabState {
  const hash = fullHash.split("&")[0]!;
  if (hash.startsWith("policy/")) {
    const orgId = hash.slice("policy/".length);
    if (orgId) return { tab: "policy", orgId };
  }
  if (hash.startsWith("sessions/")) {
    const session = hash.slice("sessions/".length);
    return session ? { tab: "sessions", session } : { tab: "sessions" };
  }
  if ((SIMPLE_TABS as readonly string[]).includes(hash))
    return { tab: hash as SimpleTab };
  return { tab: "orgs" };
}

export default function AiForOfficePage() {
  usePageHistory();
  const { t } = useTranslation("ai");
  // The policy editor's unsaved edits. Its own guard covers links and leaving
  // the page; the tabs and the browser's Back swap it out here.
  const policyDirtyRef = useRef(false);
  // Where the user was going when the edits stopped them.
  const [pendingLeave, setPendingLeave] = useState<TabState | null>(null);
  const onPolicyDirtyChange = useCallback((dirty: boolean) => {
    policyDirtyRef.current = dirty;
    // The question goes with the edits that it was about.
    if (!dirty) setPendingLeave(null);
  }, []);
  const stateRef = useRef<TabState>({ tab: "orgs" });
  const [state, setState] = useHashState<TabState>(
    { tab: "orgs" },
    (hash) => {
      const next = getStateFromHash(hash);
      const open = stateRef.current;
      if (open.tab !== "policy" || (next.tab === "policy" && next.orgId === open.orgId)) return next;
      if (!policyDirtyRef.current) return next;
      setPendingLeave(next);
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${window.location.search}#policy/${open.orgId}`,
      );
      return open;
    },
  );
  stateRef.current = state;
  // No tab is drawn before the address was read: its list would ask for its
  // rows and write its page size into the address of another tab's link.
  const [addressRead] = useHashState(false, () => true);
  const { permissions, can } = usePermissions();
  const canReadTemplates = can("client_ai_templates", "read");
  // While permissions load, a #templates deep link keeps its tab selected
  // (next to the spinner) rather than leaving no tab active.
  const visibleTabs = SIMPLE_TABS.filter(
    (tab) =>
      tab !== "templates" ||
      canReadTemplates ||
      (permissions === undefined && state.tab === "templates"),
  );
  const waiting =
    !addressRead || (state.tab === "templates" && permissions === undefined);
  const templatesDenied =
    state.tab === "templates" && permissions !== undefined && !canReadTemplates;
  const view: TabState = templatesDenied ? { tab: "orgs" } : state;

  useEffect(() => {
    if (!templatesDenied) return;
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}#orgs`,
    );
    setState({ tab: "orgs" });
  }, [templatesDenied, setState]);

  const goTo = (next: TabState) => {
    window.location.hash =
      next.tab === "policy" ? `policy/${next.orgId}` : next.session ? `sessions/${next.session}` : next.tab;
    setState(next);
  };
  const switchTab = (tab: SimpleTab) => {
    if (policyDirtyRef.current) setPendingLeave({ tab });
    else goTo({ tab });
  };

  const openPolicy = (orgId: string) => goTo({ tab: "policy", orgId });

  return (
    <div className="space-y-6">
      <PageHeader
        title={t("aiForOfficePage.title")}
        badge={<MaturityBadge feature="ai_for_office" />}
        description={t("aiForOfficePage.description")}
      />

      <div className="border-b">
        <nav className="-mb-px flex gap-4">
          {visibleTabs.map((tab) => {
            const active =
              view.tab === tab || (tab === "orgs" && view.tab === "policy");
            return (
              <button
                key={tab}
                type="button"
                onClick={() => switchTab(tab)}
                className={`border-b-2 px-1 pb-2 text-sm font-medium transition-colors ${
                  active
                    ? "border-primary text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground"
                }`}
                data-testid={`ai-office-tab-${tab}`}
              >
                {t(/* i18n-dynamic */ `aiForOfficePage.tabs.${tab}`)}
              </button>
            );
          })}
        </nav>
      </div>

      <ConfirmDialog
        open={pendingLeave !== null}
        onClose={() => setPendingLeave(null)}
        onConfirm={() => {
          policyDirtyRef.current = false;
          if (pendingLeave) goTo(pendingLeave);
          setPendingLeave(null);
        }}
        variant="warning"
        title={t("policyEditor.discardTitle")}
        message={t("policyEditor.discardMessage")}
        confirmLabel={t("policyEditor.discardConfirm")}
        confirmTestId="ai-office-policy-discard-confirm"
      />

      {waiting && (
        <div
          className="flex items-center justify-center py-12"
          data-testid="ai-office-tab-loading"
        >
          <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
        </div>
      )}
      {addressRead && view.tab === "orgs" && <OrgsTab onOpenPolicy={openPolicy} />}
      {addressRead && view.tab === "policy" && (
        <PolicyEditor
          key={view.orgId}
          orgId={view.orgId}
          onBack={() => switchTab("orgs")}
          onDirtyChange={onPolicyDirtyChange}
        />
      )}
      {addressRead && view.tab === "sessions" && <SessionsTab />}
      {addressRead && view.tab === "usage" && <UsageTab />}
      {addressRead && view.tab === "templates" && canReadTemplates && <TemplatesTab />}
    </div>
  );
}
