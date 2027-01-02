import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { usePageHistory } from "@/lib/usePageHistory";
import { BarChart3, Building2, FileText, Loader2, MessagesSquare } from "lucide-react";
import { useHashState } from "@/lib/useHashState";
import { keepHashAcrossOrgSwitch } from "@/lib/orgSwitch";
import { usePermissions } from "@/lib/permissions";
import MaturityBadge from "@/components/shared/MaturityBadge";
import { ConfirmDialog } from "@/components/shared/ConfirmDialog";
import { OverflowTabs, overflowPanelId, overflowTabId } from "@/components/shared/OverflowTabs";
import { PageHeader } from "@/components/shared/PageHeader";
import { useRead } from "@/components/shared/states";
import { navigateTo } from "@/lib/navigation";
import { fetchWithAuth } from "../../stores/auth";
import OrgsTab, { NotEnabledNotice, PARTNER_OFF } from "./OrgsTab";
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
const TAB_TEST_ID = "ai-office-tab-";
const TAB_ICONS: Record<SimpleTab, ReactNode> = {
  orgs: <Building2 className="h-4 w-4" aria-hidden="true" />,
  sessions: <MessagesSquare className="h-4 w-4" aria-hidden="true" />,
  usage: <BarChart3 className="h-4 w-4" aria-hidden="true" />,
  templates: <FileText className="h-4 w-4" aria-hidden="true" />,
};

const SERVER_OFF = "client_ai_not_configured";
/** What a server says that sends no code yet. */
const OFF_WITHOUT_CODE = "Breeze AI for Office is not enabled";

/**
 * Whether AI for Office is on. Every route of the admin group answers the same
 * 404 while it is off, before it looks at permissions, so one read speaks for
 * all tabs: the add-in files, which ask no database. Any other failure is not
 * an "off": the open tab says what is wrong. Nor is a 404 of another kind: during
 * an upgrade the server can be older than this page and not know the address yet.
 */
async function readSwitch(url: string, signal: AbortSignal): Promise<"on" | "partnerOff" | "serverOff"> {
  const res = await fetchWithAuth(url, { signal });
  if (res.status === 401) void navigateTo("/login", { replace: true });
  if (res.status !== 404) return "on";
  const body = (await res.json().catch(() => null)) as { code?: unknown; error?: unknown } | null;
  if (body?.code === PARTNER_OFF) return "partnerOff";
  return body?.code === SERVER_OFF || (body?.code === undefined && body?.error === OFF_WITHOUT_CODE) ? "serverOff" : "on";
}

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

/**
 * What another organization at the top keeps of the address: the tab. An open
 * session, a policy and the page or filter of a list belong to the one before.
 */
export function hashAcrossOrgSwitch(fullHash: string): SimpleTab {
  const { tab } = getStateFromHash(fullHash.replace(/^#/, ""));
  return tab === "policy" ? "orgs" : tab;
}

export default function AiForOfficePage() {
  usePageHistory();
  const { t } = useTranslation("ai");
  useEffect(() => keepHashAcrossOrgSwitch(() => hashAcrossOrgSwitch(window.location.hash)), []);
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
  const officeSwitch = useRead("/client-ai/admin/addin-manifests", readSwitch);
  const off = officeSwitch.data === "partnerOff" || officeSwitch.data === "serverOff";
  // No tab asks for its rows before it is known that the server answers them.
  const ready = addressRead && !officeSwitch.loading && !off;
  const waiting =
    !addressRead || officeSwitch.loading || (state.tab === "templates" && permissions === undefined);
  const templatesDenied =
    state.tab === "templates" && permissions !== undefined && !canReadTemplates;
  const view: TabState = templatesDenied ? { tab: "orgs" } : state;
  // The policy of an organization belongs to the list that it was opened from.
  const openTab: SimpleTab = view.tab === "policy" ? "orgs" : view.tab;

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

      {/* Mounted before the answer, so that the notice is announced; out of the flow while it is empty. */}
      <div role="status" data-testid="ai-office-switch-status" className={off ? undefined : "sr-only"}>
        {off && <NotEnabledNotice partnerOff={officeSwitch.data === "partnerOff"} />}
      </div>

      <OverflowTabs
        tabs={visibleTabs.map((tab) => ({
          id: tab,
          label: t(/* i18n-dynamic */ `aiForOfficePage.tabs.${tab}`),
          icon: TAB_ICONS[tab],
        }))}
        activeTab={openTab}
        onTabChange={(tab) => switchTab(tab as SimpleTab)}
        testIdPrefix={TAB_TEST_ID}
        mobileMode="scroll"
        ariaLabel={t("aiForOfficePage.title")}
      />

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

      <div role="tabpanel" id={overflowPanelId(openTab, TAB_TEST_ID)} aria-labelledby={overflowTabId(openTab, TAB_TEST_ID)}>
        {waiting && !off && (
          <div
            className="flex items-center justify-center py-12"
            data-testid="ai-office-tab-loading"
          >
            <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
          </div>
        )}
        {ready && view.tab === "orgs" && <OrgsTab onOpenPolicy={openPolicy} />}
        {ready && view.tab === "policy" && (
          <PolicyEditor
            key={view.orgId}
            orgId={view.orgId}
            onBack={() => switchTab("orgs")}
            onDirtyChange={onPolicyDirtyChange}
          />
        )}
        {ready && view.tab === "sessions" && <SessionsTab />}
        {ready && view.tab === "usage" && <UsageTab />}
        {ready && view.tab === "templates" && canReadTemplates && <TemplatesTab />}
      </div>
    </div>
  );
}
