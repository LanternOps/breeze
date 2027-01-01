import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ChatController, type ChatState } from '../chat/chatController';
import { ChatThread } from './ChatThread';
import { ChatToolbar } from './ChatToolbar';
import { Composer, DEFAULT_CONTEXT_OPTIONS } from './Composer';
import { TemplatePicker } from './TemplatePicker';
import { QuickActions } from './QuickActions';
import { BrandingFooter } from './BrandingFooter';
import { HistoryPanel } from './HistoryPanel';
import { ChangesPanel } from './ChangesPanel';
import type { ClientHost } from '../api/types';
import type { ClientSession } from '../auth/session';
import type { HostAdapter } from '../host/types';

const BANNER_COLORS: Record<NonNullable<ChatState['banner']>['kind'], string> = {
  blocked: 'border-purple-300 bg-purple-50 text-purple-800',
  notice: 'border-amber-300 bg-amber-50 text-amber-800',
  error: 'border-red-300 bg-red-50 text-red-700',
};

/** Above the text field, where it is seen whatever the thread shows. */
function PaneMessages({
  state,
  onDismiss,
  onAskAgain,
}: {
  state: ChatState;
  onDismiss: () => void;
  onAskAgain: () => void;
}) {
  if (!state.banner && !state.waiting) return null;
  return (
    <div className="max-h-40 shrink-0 space-y-1 overflow-y-auto px-2 pb-2">
      {state.banner && (
        <div
          // Another text is another message: a new element is read out, a changed one may not be.
          key={state.banner.text}
          role="alert"
          className={`flex items-start justify-between gap-2 rounded-md border p-2 text-xs ${BANNER_COLORS[state.banner.kind]}`}
          data-testid="chat-banner"
        >
          <span className="min-w-0 break-words">{state.banner.text}</span>
          <button type="button" onClick={onDismiss} className="font-semibold" aria-label="Dismiss">
            ×
          </button>
        </div>
      )}
      {state.waiting && (
        <div
          role="alert"
          className={`flex items-center justify-between gap-2 rounded-md border p-2 text-xs ${BANNER_COLORS.notice}`}
          data-testid="chat-waiting"
        >
          <span>The connection was lost. Breeze may still be working on the answer.</span>
          <button
            type="button"
            onClick={onAskAgain}
            disabled={state.waiting === 'asking'}
            className="shrink-0 font-semibold underline disabled:opacity-50"
            data-testid="ask-again"
          >
            Ask again
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * The composition root: the single place the concrete host adapter is chosen and
 * injected into the host-neutral controller/components. `host` is the
 * object-model seam (Excel/Word/…); `clientHost` is the wire discriminant
 * threaded to the server so it serves the matching tool registry + prompt.
 */
export function ChatPane({
  session,
  host,
  clientHost,
}: {
  session: ClientSession;
  host: HostAdapter;
  clientHost: ClientHost;
}) {
  const controller = useMemo(() => new ChatController({ host, clientHost }), [host, clientHost]);
  useEffect(() => () => controller.dispose(), [controller]);

  const [historyOpen, setHistoryOpen] = useState(false);
  // Changelog: the client-facing "here's what the assistant changed" panel.
  const [changesOpen, setChangesOpen] = useState(false);
  const historyButton = useRef<HTMLButtonElement>(null);
  const changesButton = useRef<HTMLButtonElement>(null);
  const threadArea = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const noun = host.documentNoun ?? 'document';

  const state = useSyncExternalStore(
    useCallback((cb: () => void) => controller.subscribe(cb), [controller]),
    () => controller.getState(),
  );
  const approvals = useSyncExternalStore(
    useCallback((cb: () => void) => controller.approvals.subscribe(cb), [controller]),
    () => controller.approvals.getPending(),
  );
  const appliedChanges = useSyncExternalStore(
    useCallback((cb: () => void) => controller.approvals.subscribe(cb), [controller]),
    () => controller.approvals.getAppliedChanges(),
  );

  const empty = state.thread.length === 0 && !state.streamingText;
  // The flag action only makes sense once a conversation exists at Breeze, which
  // a question that was not sent does not make.
  const conversationStarted =
    !!state.streamingText ||
    state.thread.some((m) => m.kind !== 'user' || (m.delivery !== 'sending' && m.delivery !== 'failed'));

  const loadHistory = useCallback(() => controller.listSessions(), [controller]);
  const resume = useCallback(
    (sessionId: string) => {
      setHistoryOpen(false);
      void controller.resumeSession(sessionId);
    },
    [controller],
  );

  return (
    <div className="relative h-screen">
      {/* Nothing behind an open panel can be reached. */}
      <div className="flex h-full flex-col" inert={historyOpen || changesOpen}>
        {/* pr-10: keep the right-side buttons clear of Office's pinned top-right pane button (Mac). */}
        <div className="flex items-center justify-between border-b border-gray-100 py-1.5 pl-3 pr-10">
          <button
            type="button"
            onClick={() => controller.startNewSession()}
            className="rounded-md px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-100"
            data-testid="new-chat-button"
          >
            + New chat
          </button>
          <div className="flex items-center gap-1">
            <button
              type="button"
              ref={changesButton}
              onClick={() => setChangesOpen(true)}
              className="rounded-md px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-100"
              data-testid="changes-button"
            >
              Changes
              {appliedChanges.length > 0 && (
                <span
                  className="ml-1 rounded-full bg-blue-100 px-1.5 text-blue-700"
                  data-testid="changes-count"
                >
                  {appliedChanges.length}
                </span>
              )}
            </button>
            <button
              type="button"
              ref={historyButton}
              onClick={() => setHistoryOpen(true)}
              className="rounded-md px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-100"
              data-testid="history-button"
            >
              History
            </button>
          </div>
        </div>
        <ChatToolbar
          writeApproval={state.writeApproval}
          autoApply={state.autoApply}
          flagged={state.flagged}
          canFlag={conversationStarted}
          onToggleAuto={(value) => controller.setAutoApply(value)}
          onFlag={() => void controller.flagConversation()}
        />
        {empty && (
          <>
            <QuickActions
              capture={host.captureContext.bind(null, 'selection')}
              onSelect={(prompt) => {
                threadArea.current?.focus({ preventScroll: true });
                void controller.send(prompt);
              }}
              {...(host.quickActions ? { compute: host.quickActions } : {})}
            />
            <TemplatePicker host={clientHost} onPick={(body) => controller.insertTemplate(body)} />
          </>
        )}
        <ChatThread
          key={state.threadKey}
          areaRef={threadArea}
          state={state}
          approvals={approvals}
          onApply={(id) => void controller.approvals.apply(id)}
          onReject={(id) => void controller.approvals.reject(id)}
          onRetry={(id) => void controller.retry(id)}
          onTakeBack={(id) => {
            inputRef.current?.focus();
            controller.takeBack(id);
          }}
          documentNoun={noun}
          contextLabels={host.contextOptions ?? DEFAULT_CONTEXT_OPTIONS}
        />
        <PaneMessages
          state={state}
          onDismiss={() => {
            threadArea.current?.focus({ preventScroll: true });
            controller.dismissBanner();
          }}
          onAskAgain={() => {
            threadArea.current?.focus({ preventScroll: true });
            void controller.askAgain();
          }}
        />
        <Composer
          inputRef={inputRef}
          draft={state.draft}
          busy={state.busy}
          contextKind={state.contextKind}
          captureSelectionAddress={host.captureSelectionAddress}
          subscribeSelectionChanged={host.subscribeSelectionChanged}
          onDraftChange={(text) => controller.setDraft(text)}
          onContextKindChange={(kind) => controller.setContextKind(kind)}
          onSend={() => void controller.send()}
          canStop={state.canStop}
          stopping={state.stopping}
          onStop={() => void controller.stop()}
          {...(host.contextOptions ? { contextOptions: host.contextOptions } : {})}
          {...(host.composerPlaceholder ? { composerPlaceholder: host.composerPlaceholder } : {})}
          {...(host.formatContextChip ? { formatContextChip: host.formatContextChip } : {})}
          documentNoun={noun}
        />
        <BrandingFooter branding={session.branding} />
      </div>

      {historyOpen && (
        <HistoryPanel
          load={loadHistory}
          onResume={resume}
          onClose={() => setHistoryOpen(false)}
          openerRef={historyButton}
        />
      )}

      {changesOpen && (
        <ChangesPanel
          changes={appliedChanges}
          documentNoun={noun}
          onRevert={(id) => void controller.approvals.revertChange(id)}
          onClose={() => setChangesOpen(false)}
          openerRef={changesButton}
        />
      )}
    </div>
  );
}
