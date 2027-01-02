import { useState } from "react";
import { Sparkles } from "lucide-react";
import WispChatWelcome from "../wisp/WispChatWelcome";
import { useWispScopeLabel } from "../wisp/useWispScopeLabel";

import AiChatMessages from "../ai/AiChatMessages";
import AiChatInput from "../ai/AiChatInput";
import AiContextBadge from "../ai/AiContextBadge";
import AiErrorBanner from "../ai/AiErrorBanner";
import { activeRetryTarget } from "@/lib/aiErrors";
import AiCostIndicator from "../ai/AiCostIndicator";
import AiNotifyToggle from "../ai/AiNotifyToggle";
import WorkspaceSessionChips from "./WorkspaceSessionChips";
import CreateTicketFromChatModal, {
  type CreateTicketFromChatModalProps,
} from "../ai/CreateTicketFromChatModal";
import { showToast } from "../shared/Toast";
import { ErrorState } from "../shared/states/ErrorState";
import { LoadingState } from "../shared/states/LoadingState";
import { StateRegion } from "../shared/states/StateRegion";
import { ActionError, handleActionError } from "@/lib/runAction";
import { usePermissions } from "@/lib/permissions";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useOrgStore } from "@/stores/orgStore";
import { useOnWindowReturn } from "@/hooks/useOnWindowReturn";
import type { AiTicketDraft } from "@breeze/shared";
import type { TabState } from "@/stores/workspaceStore";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";

interface WorkspaceChatPanelProps {
  tab: TabState;
  /** #9427 W3: move this tab's conversation to the side panel (WorkspacePage owns the flow). */
  onContinueInPanel?: () => void;
}

export default function WorkspaceChatPanel({ tab, onContinueInPanel }: WorkspaceChatPanelProps) {
  const { t } = useTranslation("ai");
  const {
    sendMessage,
    approveExecution,
    clearPendingApproval,
    approvePlan,
    abortPlan,
    pauseAi,
    interruptResponse,
    clearError,
    retryLastTurn,
    retryRestoreTab,
    draftTicketFromChat,
    saveTicketFromChat,
    setComposerDraft,
    recheckPendingApprovals,
    wispGrantAvailable,
  } = useWorkspaceStore();
  // #9431: an approval card may have been decided in another window meanwhile.
  useOnWindowReturn(() => recheckPendingApprovals?.());

  // The draft and the ticket itself both ask for it.
  const mayCreateTicket = usePermissions().can("tickets", "write");
  /** The chat that the open ticket form was opened from; another one may be shown meanwhile. */
  const [ticketTab, setTicketTab] = useState<Pick<TabState, "id" | "orgId"> | null>(null);
  // The draft names the organization; without one, the conversation does.
  const ticketOrgName = useOrgStore((s) => (ticketTab?.orgId ? s.organizations?.find((o) => o.id === ticketTab.orgId)?.name : undefined));
  const [draft, setDraft] = useState<AiTicketDraft | null>(null);
  const [busy, setBusy] = useState(false);

  // #10195: a tab under a Wisp grant speaks as Wisp throughout — its replies,
  // its empty state and its composer — not only in the mode label above.
  const tabWisp = tab.wisp?.kind === "wisp" ? tab.wisp : null;
  const wispScopeLabel = useWispScopeLabel(tabWisp?.orgId ?? null);
  // #10289: beside an active grant "Breeze AI" alone reads as Wisp, so say it isn't.
  const plainLabel = tab.plainChosen || wispGrantAvailable ? t("wisp.plainChat.label") : t("aiChatSidebar.title");

  // Not read is not empty: without messages the tab would draw a new chat.
  // Messages held from before stay on screen, under the error.
  const unread = tab.messages.length === 0 ? tab.restoreState : undefined;

  const hasAssistantMsg = tab.messages.some((m) => m.role === "assistant");
  const canCreateTicket = !!tab.sessionId && hasAssistantMsg;

  const openTicketModal = async () => {
    setBusy(true);
    setTicketTab({ id: tab.id, orgId: tab.orgId });
    try {
      setDraft(await draftTicketFromChat(tab.id));
    } catch (err) {
      console.error(
        "[Workspace] Ticket draft failed; falling back to manual entry:",
        err,
      );
      setDraft(null);
      showToast({
        type: "warning",
        message: t("workspaceChatPanel.errors.autoDraft"),
      });
    } finally {
      setBusy(false);
    }
  };

  const submitTicket: CreateTicketFromChatModalProps["onSubmit"] = async (
    payload,
  ) => {
    if (!ticketTab) return;
    setBusy(true);
    try {
      await saveTicketFromChat(ticketTab.id, { ...payload, priority: undefined });
      setTicketTab(null);
      setDraft(null);
    } catch (err) {
      if (err instanceof ActionError) return; // already toasted by runAction
      handleActionError(err, t("workspaceChatPanel.errors.createTicket"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-end gap-2 border-b border-gray-200/50 px-4 py-1.5 dark:border-gray-700/50">
        {/* On a phone the names have the first line, and the buttons the next. */}
        <div className="mr-auto flex min-w-0 items-center gap-2 max-sm:basis-full max-sm:empty:hidden">
          {/* #10142: say which assistant this tab is — Wisp only when its
              session runs (or will be created) under a grant. Nothing while
              the tab is still finding out. */}
          {tab.wisp && (
            <span
              data-testid="workspace-chat-mode"
              data-mode={tab.wisp.kind}
              className={`inline-flex shrink-0 items-center gap-1 text-xs font-semibold ${
                tab.wisp.kind === "wisp" ? "text-primary" : "text-gray-600 dark:text-gray-300"
              }`}
            >
              {tab.wisp.kind === "wisp" && <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
              {tab.wisp.kind === "wisp" ? t("wisp.title") : plainLabel}
            </span>
          )}
          <WorkspaceSessionChips
            orgId={tab.orgId}
            deviceLabel={tab.deviceLabel}
            deviceId={tab.deviceId}
            m365ConnectionId={tab.m365ConnectionId}
          />
        </div>
        {tab.sessionId && onContinueInPanel && (
          <button
            type="button"
            onClick={onContinueInPanel}
            data-testid="workspace-continue-in-panel"
            className="rounded px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800"
          >
            {t("aiConversationMove.continueInPanel")}
          </button>
        )}
        <AiNotifyToggle />
        {mayCreateTicket && (
          <button
            type="button"
            onClick={openTicketModal}
            disabled={!canCreateTicket}
            className="rounded px-2 py-1 text-xs font-medium text-blue-600 hover:bg-blue-50 disabled:opacity-40 dark:text-blue-400 dark:hover:bg-blue-950/40"
          >
            {t("workspaceChatPanel.createTicket")}
          </button>
        )}
      </div>

      {/* Cost indicator */}
      <AiCostIndicator enabled isStreaming={tab.isStreaming} />

      {/* Context badge */}
      {tab.pageContext && (
        <div className="border-b border-gray-200/50 px-4 py-2 dark:border-gray-700/50">
          <AiContextBadge context={tab.pageContext} />
        </div>
      )}

      {/* Error banner */}
      {tab.error && (
        <AiErrorBanner
          testId="workspace-error-banner"
          error={tab.errorAction === "continue_in_panel" ? t("aiConversationMove.chooseModelInPanel") : tab.error}
          retryTarget={activeRetryTarget({ error: tab.error, retryTarget: tab.retryTarget ?? null })}
          busy={tab.isStreaming || tab.isLoading || tab.restoreState === "loading"}
          onRetry={() => void retryLastTurn(tab.id)}
          onDismiss={() => clearError(tab.id)}
          dismissLabel={t("workspaceChatPanel.dismiss")}
          className="flex items-center justify-between gap-2 border-b border-red-300/50 bg-red-100/50 px-4 py-2 dark:border-red-800/50 dark:bg-red-900/20"
          textClassName="text-xs text-red-400"
          buttonClassName="text-xs text-red-400 hover:text-red-300"
        >
          {tab.errorAction === "continue_in_panel" && onContinueInPanel && (
            <button
              type="button"
              onClick={onContinueInPanel}
              data-testid="workspace-error-continue-in-panel"
              className="ml-auto shrink-0 text-xs font-medium text-red-400 underline underline-offset-2 hover:text-red-300"
            >
              {t("aiConversationMove.continueInPanel")}
            </button>
          )}
        </AiErrorBanner>
      )}

      {/* #9427: attached to a running turn whose replay was too large to send. */}
      {tab.joinedMidResponse && (
        <div
          className="border-b border-gray-200/50 px-4 py-1.5 text-xs text-gray-500 dark:border-gray-700/50 dark:text-gray-400"
          data-testid="workspace-joined-mid-response"
        >
          {t("aiConversationMove.joinedMidResponse")}
        </div>
      )}

      {/* A restored tab without its old conversation is empty for a reason. */}
      {!tab.sessionId && tab.lostSession && (
        <p className="border-b px-4 py-2 text-xs text-muted-foreground" role="status" data-testid="workspace-lost-session">
          {tab.lostSession === "closed" ? t("workspaceChatPanel.sessionClosed") : t("aiErrorBanner.conversationGone")}
        </p>
      )}

      <StateRegion
        label={t("workspaceChatPanel.conversation")}
        className={unread ? "flex-1 overflow-y-auto p-4" : ""}
      >
        {tab.restoreState === "failed" && (
          <ErrorState
            title={t("workspaceChatPanel.errors.restore")}
            message={t("workspaceChatPanel.errors.restoreHint")}
            onRetry={() => void retryRestoreTab(tab.id)}
            busy={tab.isStreaming || tab.isLoading}
            size={unread ? "md" : "sm"}
            testId="workspace-restore-error"
          />
        )}
        {unread === "loading" && <LoadingState layout="block" testId="workspace-restore-loading" />}
      </StateRegion>

      {/* Messages */}
      {!unread && <AiChatMessages
        messages={tab.messages}
        chatRuns={tab.chatRuns}
        pendingApproval={tab.pendingApproval}
        pendingPlan={tab.pendingPlan}
        activePlan={tab.activePlan}
        approvalMode={tab.approvalMode}
        isPaused={tab.isPaused}
        onApprove={(id) => approveExecution(tab.id, id, true)}
        onReject={(id) => approveExecution(tab.id, id, false)}
        onApprovePlan={(approved) => approvePlan(tab.id, approved)}
        onAbortPlan={() => abortPlan(tab.id)}
        onPauseAi={(paused) => pauseAi(tab.id, paused)}
        onSendQuickAction={(prompt) => sendMessage(tab.id, prompt)}
        onIntentDecided={() => clearPendingApproval(tab.id)}
        layout="page"
        showTimeDividers
        assistantLabel={tabWisp ? t("wisp.title") : undefined}
        emptyState={
          tabWisp ? (
            <WispChatWelcome
              key={tabWisp.grantId}
              grantId={tabWisp.grantId}
              orgId={tabWisp.orgId}
              scopeLabel={wispScopeLabel}
              onSuggest={(prompt) => sendMessage(tab.id, prompt)}
            />
          ) : undefined
        }
      />}

      {/* Input, in the thread's reading-width column (W01 #10211) */}
      <div className="mx-auto w-full max-w-3xl print:hidden" data-testid="workspace-composer">
        <AiChatInput
          conversationId={tab.id}
          onSend={(content) => sendMessage(tab.id, content)}
          value={tab.composerDraft}
          onValueChange={(value) => setComposerDraft(tab.id, value)}
          onInterrupt={() => interruptResponse(tab.id)}
          disabled={tab.isLoading || !!unread || tab.restoreState === "loading"}
          isStreaming={tab.isStreaming}
          isInterrupting={tab.isInterrupting}
          turnFailed={tab.error !== null}
          placeholder={tabWisp ? t("wisp.composer.placeholder") : undefined}
        />
      </div>

      {ticketTab && (
        <CreateTicketFromChatModal
          draft={draft}
          orgName={draft?.orgName ?? ticketOrgName ?? null}
          deviceHostname={draft?.deviceHostname ?? null}
          busy={busy}
          onCancel={() => {
            if (!busy) {
              setTicketTab(null);
              setDraft(null);
            }
          }}
          onSubmit={submitTicket}
        />
      )}
    </div>
  );
}
