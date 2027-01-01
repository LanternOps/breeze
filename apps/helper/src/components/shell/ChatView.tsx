import { memo, useEffect, useId, useMemo, useRef } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useShallow } from 'zustand/react/shallow';
import { chatBusy } from '../../stores/chatBusy';
import { useChatStore } from '../../stores/chatStore';
import ChatFileCard, {
  openWorkspaceFile,
  type WorkspaceFileSummary,
} from '../workspace/ChatFileCard';
import { productName, useT, useUiContext } from '../../i18n/uiContext';
import { SafeMarkdownImage, SafeMarkdownLink } from '../../lib/safeMarkdown';
import { SuggestedPrompts } from '../../assistant/SuggestedPrompts';
import { RequestProposalCard } from '../../assistant/RequestProposalCard';
import { useCapabilitiesStore } from '../../shell/capabilitiesStore';
import { usePartnerName } from '../../shell/identity';
import { greetingName, useOsAccount } from '../../home/osAccount';

// Extracted from App.tsx's default return (messages map, composer,
// ThinkingIndicator). Reads the chat store directly, as App did. The composer
// draft is owned by the shell (single definition) and threaded through props so
// text survives a panel <-> full-swap conversion across the breakpoint.

// Citation token the model is instructed to emit for every passage it cites
// (see workspaceChatTools.ts's get_file_passages description): [file:<id>|<relPath>].
const CITATION_RE = /\[file:([^|\]]+)\|([^\]]+)\]/g;

// Every stream delta re-renders the whole chat. Finished answers are skipped as
// long as each prop passed here keeps its identity.
const Markdown = memo(ReactMarkdown);
const REMARK_PLUGINS = [remarkGfm];

interface FileResolution {
  relPath: string;
  openPath: string | null;
}

/**
 * Resolves citation tokens to an openable file: scans every tool_result in
 * the session for `search_workspace_files`/`get_file_passages` output rows
 * (duck-typed by an output `files`/`passages` array — robust to toolName
 * being unset on live-streamed tool_result messages, since the wire's
 * `tool_result` SSE event carries no toolName, only toolUseId) and keeps the
 * last row seen per fileIndexId.
 */
function buildFileResolutionMap(messages: { role: string; toolOutput?: unknown }[]) {
  const map = new Map<string, FileResolution>();
  for (const msg of messages) {
    if (msg.role !== 'tool_result') continue;
    const output = msg.toolOutput as
      | { files?: WorkspaceFileSummary[]; passages?: WorkspaceFileSummary[] }
      | undefined;
    const rows = output?.files ?? output?.passages;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (row && typeof row.fileIndexId === 'string' && typeof row.relPath === 'string') {
        map.set(row.fileIndexId, { relPath: row.relPath, openPath: row.openPath ?? null });
      }
    }
  }
  return map;
}

function fileBaseName(relPath: string): string {
  const parts = relPath.split('/');
  return parts[parts.length - 1] || relPath;
}

function CitationChip({
  fileIndexId,
  resolution,
  username,
}: {
  fileIndexId: string;
  resolution: FileResolution;
  username: string | null;
}) {
  // A resolution with a null openPath cannot be opened (openWorkspaceFile
  // no-ops immediately), so render the chip disabled/non-interactive — matching
  // ChatFileCard's Open button — rather than a clickable chip that silently
  // does nothing. Still labeled and title-tooltipped.
  const openable = resolution.openPath !== null;
  return (
    <button
      type="button"
      className="helper-citation-chip"
      title={resolution.relPath}
      disabled={!openable}
      onClick={() => {
        openWorkspaceFile(fileIndexId, resolution.openPath, username);
      }}
    >
      {fileBaseName(resolution.relPath)}
    </button>
  );
}

/**
 * Replaces `[file:<id>|<relPath>]` citation tokens found in markdown text
 * children with clickable chips; an id that doesn't resolve (not seen in any
 * tool_result this session) is left as plain text — no chip. Only string
 * children are scanned; nested markdown elements (links, code, bold) pass
 * through untouched.
 */
function withCitations(
  children: React.ReactNode,
  resolveMap: Map<string, FileResolution>,
  username: string | null,
): React.ReactNode {
  const items = Array.isArray(children) ? children : [children];
  const out: React.ReactNode[] = [];

  items.forEach((child, itemIndex) => {
    if (typeof child !== 'string') {
      out.push(child);
      return;
    }

    let lastIndex = 0;
    let match: RegExpExecArray | null;
    let matchIndex = 0;
    CITATION_RE.lastIndex = 0;
    while ((match = CITATION_RE.exec(child))) {
      const [full, fileIndexId] = match;
      if (match.index > lastIndex) out.push(child.slice(lastIndex, match.index));

      const resolution = resolveMap.get(fileIndexId);
      if (resolution) {
        out.push(
          <CitationChip
            key={`cite-${itemIndex}-${matchIndex}`}
            fileIndexId={fileIndexId}
            resolution={resolution}
            username={username}
          />,
        );
      } else {
        out.push(full);
      }
      lastIndex = match.index + full.length;
      matchIndex += 1;
    }
    if (lastIndex < child.length) out.push(child.slice(lastIndex));
  });

  return out;
}

type ToolCallState = 'running' | 'done' | 'failed';

/**
 * Resolves each tool_use message's indicator state (#11727). A tool is
 * `running` only while the turn is streaming, it belongs to the current turn
 * (after the last user message), and no tool_result with its toolUseId has
 * arrived. Persisted rows carry no toolUseId, so a reloaded session can't be
 * matched by id — it is never streaming, so every indicator settles anyway.
 */
function buildToolCallStates(
  messages: { id: string; role: string; toolUseId?: string; isError?: boolean }[],
  isStreaming: boolean,
): Map<string, ToolCallState> {
  const results = new Map<string, boolean>();
  let lastUserIndex = -1;
  messages.forEach((msg, i) => {
    if (msg.role === 'user') lastUserIndex = i;
    if (msg.role === 'tool_result' && msg.toolUseId) {
      results.set(msg.toolUseId, msg.isError === true);
    }
  });

  const states = new Map<string, ToolCallState>();
  messages.forEach((msg, i) => {
    if (msg.role !== 'tool_use') return;
    const isError = msg.toolUseId ? results.get(msg.toolUseId) : undefined;
    if (isError !== undefined) {
      states.set(msg.id, isError ? 'failed' : 'done');
    } else {
      states.set(msg.id, isStreaming && i > lastUserIndex ? 'running' : 'done');
    }
  });
  return states;
}

function ToolCallIndicator({ state }: { state: ToolCallState }) {
  const t = useT();
  // The label carries the outcome; the status glyph below is aria-hidden. The
  // step's own name is the program's, and says nothing to the person.
  const label =
    state === 'running'
      ? t('chat.tool.runningGeneric')
      : state === 'failed'
        ? t('chat.tool.failedGeneric')
        : t('chat.tool.doneGeneric');
  return (
    <div
      className="helper-tool-indicator text-ws-secondary"
      data-testid="tool-call-indicator"
      data-state={state}
    >
      {state === 'running' ? (
        <span className="helper-spinner" />
      ) : (
        <span className={`helper-tool-status helper-tool-status-${state}`} aria-hidden="true">
          {state === 'failed' ? '!' : '✓'}
        </span>
      )}
      <span>{label}</span>
    </div>
  );
}

function ThinkingIndicator() {
  const t = useT();
  return (
    <div className="helper-message helper-message-assistant bg-ws-surface rounded-surface">
      <div className="helper-thinking">
        <span className="helper-thinking-dot" />
        <span className="helper-thinking-dot" />
        <span className="helper-thinking-dot" />
        <span className="helper-thinking-label text-ws-secondary">{t('chat.thinking')}</span>
      </div>
    </div>
  );
}

export default function ChatView({
  draft,
  setDraft,
}: {
  draft: string;
  setDraft: (value: string) => void;
}) {
  const chat = useChatStore();
  const { messages, isStreaming, username, sendMessage, retryMessage, readAgain, reading, returnedText, approvalNeeded } = chat;
  const busy = chatBusy(chat);
  // The same name Home and Welcome greet by; the chat's own username (the OS
  // username) is the last fallback, while the account is still loading.
  const greetName = greetingName(useOsAccount()) ?? username;
  const partner = usePartnerName();
  // Request proposals show only while requests are on (the Requests tab's rule).
  const requestsOn = useCapabilitiesStore((s) => s.server?.requests === 'on');
  const t = useT();
  const uiContext = useUiContext();
  const fieldId = useId();
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  // Same array until a tool result itself is added, replaced or removed.
  const toolResults = useChatStore(useShallow((s) => s.messages.filter((m) => m.role === 'tool_result')));
  const markdownComponents = useMemo<Components>(() => {
    const files = buildFileResolutionMap(toolResults);
    return {
      p: ({ children }) => <p>{withCitations(children, files, username)}</p>,
      li: ({ children }) => <li>{withCitations(children, files, username)}</li>,
      // AI-authored markdown images must never auto-load —
      // see lib/safeMarkdown.tsx for why.
      img: ({ src, alt }) => <SafeMarkdownImage src={src} alt={alt} />,
      a: ({ href, children }) => <SafeMarkdownLink href={href}>{children}</SafeMarkdownLink>,
    };
  }, [toolResults, username]);
  const toolCallStates = useMemo(
    () => buildToolCallStates(messages, isStreaming),
    [messages, isStreaming],
  );

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // A question the server refused comes back into the box, ahead of anything
  // typed meanwhile. Taken from the store at once, so it comes back only once.
  useEffect(() => {
    const back = useChatStore.getState().returnedText;
    if (!back) return;
    useChatStore.setState({ returnedText: null });
    setDraft(draft.trim() ? `${back}\n\n${draft}` : back);
  }, [returnedText, draft, setDraft]);

  // The pressed button goes away or is switched off: the focus stays in the chat.
  const focusBox = () => composerRef.current?.focus({ preventScroll: true });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim() || busy) return;
    setDraft('');
    void sendMessage(draft);
    focusBox();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit(e);
    }
  };

  return (
    <>
      {/* Messages */}
      <div className="helper-messages" data-testid="chat-view">
        {messages.length === 0 && (
          <div className="helper-empty text-ws-secondary">
            <p>
              {greetName
                ? t('chat.greetingNamed', { user: greetName, name: productName(uiContext) })
                : t('chat.greeting', { name: productName(uiContext) })}
            </p>
            <p>{t('chat.greetingHint')}</p>
            <SuggestedPrompts
              onPick={(text) => {
                void sendMessage(text);
                focusBox();
              }}
            />
          </div>
        )}

        {/* Announced as a whole once the answer is done, not piece by piece. */}
        <div role="log" aria-label={t('shell.tab.assistant')} aria-busy={isStreaming} className="flex flex-col gap-2">
          {messages.map((msg) => {
            if (msg.role === 'request_proposal') {
              return requestsOn && msg.proposalId ? (
                <RequestProposalCard
                  key={msg.id}
                  proposalId={msg.proposalId}
                  onDismissed={() => composerRef.current?.focus()}
                />
              ) : null;
            }

            if (msg.role === 'tool_use') {
              return (
                <ToolCallIndicator
                  key={msg.id}
                  state={toolCallStates.get(msg.id) ?? 'done'}
                />
              );
            }

            if (msg.role === 'tool_result') {
              // Only search_workspace_files results render as cards (duck-typed
              // via an output `files` array — get_file_passages and any other
              // tool result stay internal, today's behavior, rendering nothing).
              const output = msg.toolOutput as { files?: WorkspaceFileSummary[] } | undefined;
              if (Array.isArray(output?.files)) {
                return <ChatFileCard key={msg.id} files={output.files} />;
              }
              return null; // Tool results are internal, not shown to end users
            }

            return (
              <div
                key={msg.id}
                className={`helper-message helper-message-${msg.role} relative bg-ws-surface rounded-surface`}
              >
                <span className="ws-sr-only">
                  {msg.role === 'user' ? t('chat.youSaid') : `${productName(uiContext)}:`}
                </span>
                <div className="helper-message-content">
                  {msg.role === 'assistant' ? (
                    <>
                      <Markdown remarkPlugins={REMARK_PLUGINS} components={markdownComponents}>
                        {msg.content}
                      </Markdown>
                      {msg.isStreaming && <span className="helper-cursor" />}
                    </>
                  ) : (
                    msg.content
                  )}
                </div>
                {msg.unsent && (
                  <p className="ws-request-error">
                    {t(msg.uncertain ? 'chat.sentUnknown' : 'chat.notSent')}{' '}
                    {msg.uncertain && !isStreaming && (
                      <>
                        <button
                          type="button"
                          className="ws-link"
                          aria-disabled={reading}
                          onClick={() => {
                            void readAgain();
                            focusBox();
                          }}
                        >
                          {t('chat.readAgain')}
                        </button>{' '}
                      </>
                    )}
                    {!busy && (
                      <button
                        type="button"
                        className="ws-link"
                        onClick={() => {
                          retryMessage(msg.id);
                          focusBox();
                        }}
                      >
                        {t(msg.uncertain ? 'chat.sendAgain' : 'requests.error.retry')}
                      </button>
                    )}
                  </p>
                )}
              </div>
            );
          })}
        </div>

        <div role="status" className="flex flex-col gap-2">
          {approvalNeeded && (
            <p className="ws-approval-line">
              {partner ? t('chat.approvalNeeded', { partnerName: partner }) : t('chat.approvalNeededGeneric')}
              {!busy && <span> {t('chat.sendEndsWait')}</span>}
            </p>
          )}
          {/* Text being written shows its own cursor. */}
          {isStreaming && !messages[messages.length - 1]?.isStreaming && <ThinkingIndicator />}
        </div>

        <div ref={messagesEndRef} />
      </div>

      {/* Input */}
      <form onSubmit={handleSubmit} className="helper-input-form bg-ws-surface border-ws-border-subtle">
        <label htmlFor={fieldId} className="ws-sr-only">
          {t('chat.inputLabel')}
        </label>
        <textarea
          id={fieldId}
          ref={composerRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('chat.placeholder')}
          rows={1}
          className="helper-input bg-ws-canvas text-ws-ink"
        />
        <button
          type="submit"
          disabled={busy || !draft.trim()}
          className="helper-btn helper-btn-send bg-ws-accent text-[var(--ws-accent-contrast)]"
        >
          {t('chat.send')}
        </button>
      </form>
    </>
  );
}
