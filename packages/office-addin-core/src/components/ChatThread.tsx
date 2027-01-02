import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { ChatState, ThreadMessage } from '../chat/chatController';
import type { PendingApproval } from '../approval/approvalStore';
import type { WorkbookContextKind } from '../api/types';
import { sentLine } from '../chat/sentContext';
import { toolLabel } from '../lib/toolLabel';
import { WritePreviewCard } from './WritePreviewCard';
import { MarkdownMessage } from './MarkdownMessage';

/** Tailwind-typography-ish spacing for rendered markdown inside assistant bubbles. */
const MARKDOWN_PROSE =
  'markdown-body [&_p]:my-1 [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 ' +
  '[&_li]:my-0.5 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:font-semibold ' +
  '[&_code]:rounded [&_code]:bg-gray-200 [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-xs ' +
  '[&_pre]:my-1 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-gray-800 [&_pre]:p-2 [&_pre]:text-gray-100 ' +
  '[&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-gray-100 ' +
  '[&_a]:text-blue-600 [&_a]:underline [&_table]:my-1 [&_table]:border-collapse [&_table]:text-xs ' +
  '[&_th]:border [&_th]:border-gray-300 [&_th]:px-1.5 [&_th]:py-0.5 [&_td]:border [&_td]:border-gray-300 [&_td]:px-1.5 [&_td]:py-0.5';

/** So close to the end, in pixels, still counts as "at the end". */
const AT_END_PX = 24;

const TOOL_STATUS_LABEL: Record<Extract<ThreadMessage, { kind: 'tool' }>['status'], string> = {
  success: 'done',
  error: 'failed',
  rejected: 'rejected',
  timeout: 'timed out',
  open: 'Result not known',
  unknown: 'Result not known',
};

function ToolRow({ item }: { item: Extract<ThreadMessage, { kind: 'tool' }> }) {
  return (
    <div className="my-1 flex items-center gap-2 text-xs text-gray-500" data-testid="tool-activity">
      <span className="rounded bg-gray-100 px-1.5 py-0.5">{toolLabel(item.toolName)}</span>
      <span>{TOOL_STATUS_LABEL[item.status]}</span>
      {item.redactions > 0 && (
        <span
          className="rounded bg-purple-100 px-1.5 py-0.5 text-purple-700"
          data-testid="redaction-badge"
        >
          {item.redactions} redacted
        </span>
      )}
    </div>
  );
}

type ContextLabels = ReadonlyArray<{ value: WorkbookContextKind; label: string }>;

function Question({
  item,
  busy,
  ended,
  noun,
  labels,
  onRetry,
  onTakeBack,
}: {
  item: Extract<ThreadMessage, { kind: 'user' }>;
  busy: boolean;
  ended: boolean;
  noun: string;
  labels: ContextLabels;
  onRetry: () => void;
  onTakeBack: () => void;
}) {
  const failed = item.delivery === 'failed';
  return (
    <div className="ml-6">
      <div className="whitespace-pre-wrap break-words rounded-lg bg-blue-600 p-2 text-sm text-white">{item.text}</div>
      {failed || item.delivery === 'unanswered' ? (
        <div className="mt-0.5 flex items-center justify-end gap-2 text-xs text-red-700" data-testid="question-not-sent">
          <span>{failed ? 'Not sent' : 'No answer came'}</span>
          {(item.tooLong || !ended) && (
            <button
              type="button"
              onClick={item.tooLong ? onTakeBack : onRetry}
              disabled={busy && !item.tooLong}
              className="font-semibold underline disabled:opacity-50"
            >
              {item.tooLong ? 'Put it back to shorten it' : 'Try again'}
            </button>
          )}
        </div>
      ) : item.sent ? (
        <div className="mt-0.5 break-words text-right text-xs text-gray-500" data-testid="question-context">
          {sentLine(item.sent, noun, labels)}
        </div>
      ) : null}
    </div>
  );
}

/** One sentence for a screen reader when a change waits; the card itself can be long. */
function waitingSentence(approvals: readonly PendingApproval[]): string {
  const { toolName, preview } = approvals.at(-1)!;
  const which = `${toolLabel(toolName)}, ${preview.target}`;
  return approvals.length === 1
    ? `A change waits for your answer: ${which}. Apply or Reject.`
    : `${approvals.length} changes wait for your answer. The newest: ${which}. Apply or Reject.`;
}

export function ChatThread({
  state,
  approvals,
  onApply,
  onReject,
  onRetry,
  onTakeBack,
  documentNoun,
  contextLabels,
  areaRef,
}: {
  state: ChatState;
  approvals: readonly PendingApproval[];
  onApply: (toolUseId: string) => void;
  onReject: (toolUseId: string) => void;
  /** "Try again" on a question that was not sent, or that has no answer. */
  onRetry: (id: number) => void;
  /** A question that is too long goes back into the text field, and the focus with it. */
  onTakeBack: (id: number) => void;
  /** What is open: "workbook", "document", "presentation", "email". */
  documentNoun: string;
  /** The names of the choices in the context picker, for the line under a question. */
  contextLabels: ContextLabels;
  /** The scroll area. It takes the focus when a pressed button goes away. */
  areaRef: RefObject<HTMLDivElement | null>;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const following = useRef(true);
  const lastTop = useRef(0);
  const [atEnd, setAtEnd] = useState(true);
  const seen = useRef({ questionId: -1, cards: new Set<string>() });

  const measure = useCallback(() => {
    const area = areaRef.current;
    if (!area) return;
    const left = area.scrollHeight - area.scrollTop - area.clientHeight;
    // One small step up is enough to get away from the words that come.
    following.current = left <= (area.scrollTop < lastTop.current ? 1 : AT_END_PX);
    lastTop.current = area.scrollTop;
    setAtEnd(following.current);
  }, [areaRef]);

  const goToEnd = useCallback(() => {
    const area = areaRef.current;
    if (!area) return;
    area.scrollTop = area.scrollHeight;
    lastTop.current = area.scrollTop;
    following.current = true;
    setAtEnd(true);
  }, [areaRef]);

  // Before paint, so that the page does not jump. A new card and the person's
  // own new question count more than where the person had scrolled to.
  useLayoutEffect(() => {
    // By its state too: a history that is read again can give an old question a new number.
    const last = state.thread.filter((m) => m.kind === 'user').at(-1);
    const questionId = last?.delivery === 'sending' || last?.delivery === 'failed' ? last.id : seen.current.questionId;
    const newCard = approvals.find((a) => !seen.current.cards.has(a.toolUseId));
    const asked = questionId > seen.current.questionId;
    seen.current = { questionId, cards: new Set(approvals.map((a) => a.toolUseId)) };
    const area = areaRef.current;
    const card = newCard && cardRefs.current.get(newCard.toolUseId);
    if (area && card) {
      // The start of the card: a tall one would else show only its buttons.
      area.scrollTop = Math.min(card.offsetTop - 8, area.scrollHeight - area.clientHeight);
      measure();
    } else if (asked || following.current) goToEnd();
  }, [state.thread, state.streamingText, state.busy, approvals, areaRef, goToEnd, measure]);

  // The room changes without a scroll: a message opens above the text field,
  // the person makes the pane narrower.
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !areaRef.current || !contentRef.current) return;
    const observer = new ResizeObserver(() => {
      if (following.current) goToEnd();
      else measure();
    });
    observer.observe(areaRef.current);
    observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [areaRef, goToEnd, measure]);

  /** For a button that goes away with its press: the focus stays in the chat. */
  const keepFocus = () => areaRef.current?.focus({ preventScroll: true });

  const working = state.busy && !state.waiting && !state.streamingText && approvals.length === 0;

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={areaRef}
        onScroll={measure}
        role="region"
        aria-label="Conversation"
        // The arrow keys scroll it, also in a web view that does not do that by itself.
        tabIndex={0}
        className="relative h-full overflow-y-auto"
        data-testid="chat-scroll"
      >
        <div ref={contentRef} className="space-y-2 p-3">
          <div role="log" aria-label="Messages" className="space-y-2">
            {state.thread.map((item) =>
              item.kind === 'user' ? (
                <Question
                  key={item.id}
                  item={item}
                  busy={state.busy}
                  ended={state.ended}
                  noun={documentNoun}
                  labels={contextLabels}
                  onRetry={() => {
                    keepFocus();
                    onRetry(item.id);
                  }}
                  onTakeBack={() => onTakeBack(item.id)}
                />
              ) : item.kind === 'assistant' ? (
                <MarkdownMessage
                  key={item.id}
                  text={item.text}
                  testId="assistant-message"
                  className={`mr-6 rounded-lg bg-gray-100 p-2 text-sm text-gray-900 ${MARKDOWN_PROSE}`}
                />
              ) : (
                <ToolRow key={item.id} item={item} />
              ),
            )}
          </div>
          {/* Not in the log: it would be read again with every word. */}
          {state.streamingText && (
            <div
              className={`mr-6 rounded-lg bg-gray-100 p-2 text-sm text-gray-900 ${MARKDOWN_PROSE}`}
              data-testid="streaming-message"
            >
              <MarkdownMessage text={state.streamingText} className="inline" />
              <span className="animate-pulse">▍</span>
            </div>
          )}
          <div role="status">
            {working && (
              <span className="animate-pulse text-sm text-gray-500" data-testid="chat-working">
                Working…
              </span>
            )}
            {state.announcement && <span className="sr-only">{state.announcement}</span>}
          </div>
          {approvals.length > 0 && (
            <div key={approvals.at(-1)!.toolUseId} role="alert" className="sr-only">
              {waitingSentence(approvals)}
            </div>
          )}
          {approvals.map((approval) => (
            <div
              key={approval.toolUseId}
              ref={(el) => {
                if (el) cardRefs.current.set(approval.toolUseId, el);
                else cardRefs.current.delete(approval.toolUseId);
              }}
            >
              <WritePreviewCard
                approval={approval}
                onApply={() => {
                  keepFocus();
                  onApply(approval.toolUseId);
                }}
                onReject={() => {
                  keepFocus();
                  onReject(approval.toolUseId);
                }}
              />
            </div>
          ))}
        </div>
      </div>
      {!atEnd && (
        <button
          type="button"
          onClick={() => {
            goToEnd();
            keepFocus();
          }}
          className="absolute bottom-2 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full border border-gray-300 bg-white px-3 py-1 text-xs font-medium text-gray-700 shadow hover:bg-gray-50"
          data-testid="go-to-newest"
        >
          Go to the newest
        </button>
      )}
    </div>
  );
}
