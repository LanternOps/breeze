import { useState, useRef, useCallback, useEffect, type ReactNode } from "react";
import { ArrowUp, Loader2, Square } from "lucide-react";
import { useTranslation } from "react-i18next";

interface AiChatInputProps {
  onSend: (message: string) => void;
  onInterrupt?: () => void;
  disabled?: boolean;
  isStreaming?: boolean;
  isInterrupting?: boolean;
  /** The last turn ended in an error: an armed message would meet the same one, so it is held. */
  turnFailed?: boolean;
  /**
   * Controlled text (#9427): the side panel keeps its draft in aiStore so a
   * refused send can put it back. Pass both or neither; without them the
   * input keeps its own state.
   */
  value?: string;
  onValueChange?: (value: string) => void;
  /** Overrides the idle placeholder (the Wisp home says "Message Wisp"). */
  placeholder?: string;
  /** Focus once for a new external draft request, after the input is enabled. */
  focusRequest?: number;
  /** The conversation the text is for: a message armed in one is never sent in another. */
  conversationId?: string | null;
  /** Rendered inside the field, left of the text (the Wisp home's Link an item button). */
  leftSlot?: ReactNode;
  /** Rendered inside the field, under the text (the docked pane's model chip row). */
  bottomSlot?: ReactNode;
}

const MAX_TEXTAREA_PX = 200;

export default function AiChatInput({
  onSend,
  onInterrupt,
  disabled,
  isStreaming,
  isInterrupting,
  turnFailed = false,
  value: controlledValue,
  onValueChange,
  placeholder,
  focusRequest,
  conversationId = null,
  leftSlot,
  bottomSlot,
}: AiChatInputProps) {
  const { t } = useTranslation("ai");
  const [localValue, setLocalValue] = useState("");
  const controlled = controlledValue !== undefined && onValueChange !== undefined;
  const value = controlled ? controlledValue : localValue;
  const setValue = controlled ? onValueChange : setLocalValue;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const focusedRequest = useRef(0);
  useEffect(() => {
    if (!focusRequest || focusedRequest.current === focusRequest || disabled || isStreaming) return;
    textareaRef.current?.focus();
    focusedRequest.current = focusRequest;
  }, [focusRequest, disabled, isStreaming]);

  // Enter while a reply is on its way arms the message: it goes out when the
  // reply ends. Editing it, Escape, Stop, a failed turn or another conversation
  // disarms it, text kept. A refused send puts its text back in this box, so
  // only the very text that was armed may go out.
  const [armedFor, setArmedFor] = useState<{ conversationId: string | null; text: string } | null>(null);
  const armed = armedFor !== null && armedFor.conversationId === conversationId && armedFor.text === value.trim();

  const handleSubmit = useCallback(() => {
    const trimmed = value.trim();
    if (!trimmed || disabled) return;
    if (isStreaming) {
      setArmedFor({ conversationId, text: trimmed });
      return;
    }
    setArmedFor(null);
    onSend(trimmed);
    setValue("");
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [value, setValue, disabled, isStreaming, onSend, conversationId]);

  useEffect(() => {
    if (armedFor === null) return;
    if (!armed || (turnFailed && !isStreaming)) setArmedFor(null);
    else if (!isStreaming && !disabled) handleSubmit();
  }, [armedFor, armed, isStreaming, disabled, turnFailed, handleSubmit]);

  // Stop, from this button or another: the technician wants quiet, not the next message.
  useEffect(() => {
    if (isInterrupting) setArmedFor(null);
  }, [isInterrupting]);

  // Wisp companion W01 (spec §4.1): Enter sends, Shift+Enter is a newline,
  // Cmd/Ctrl+Enter still sends. An Enter that confirms an IME candidate
  // (Japanese, Chinese, Korean input) must never send: `isComposing` covers
  // Chrome and Firefox, keyCode 229 covers Safari, which reports the
  // confirming keydown with isComposing already false.
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape" && armed) {
      e.preventDefault();
      e.stopPropagation();
      setArmedFor(null);
      return;
    }
    if (e.key !== "Enter") return;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.shiftKey && !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    handleSubmit();
  };

  const handleInput = () => {
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(textarea.scrollHeight, MAX_TEXTAREA_PX)}px`;
    }
  };

  return (
    <div className="bg-background p-3">
      <div
        data-testid="ai-chat-composer-box"
        className="rounded-2xl border bg-background px-3 py-2 focus-within:border-primary focus-within:ring-1 focus-within:ring-primary"
      >
        <div className="flex items-end gap-2">
          {leftSlot}
          <textarea
            ref={textareaRef}
            value={value}
            onChange={(e) => {
              setArmedFor(null);
              setValue(e.target.value);
            }}
            onKeyDown={handleKeyDown}
            onInput={handleInput}
            placeholder={
              isStreaming
                ? t("aiChatInput.waiting")
                : (placeholder ?? t("aiChatInput.placeholder"))
            }
            aria-label={placeholder ?? t("aiChatInput.placeholder")}
            // Typable while a reply is on its way: a disabled box drops the
            // focus, and the next message would need a click first.
            disabled={disabled}
            rows={1}
            data-testid="ai-chat-input"
            className="max-h-[200px] min-h-8 flex-1 resize-none border-0 bg-transparent px-1 py-1.5 text-sm text-foreground placeholder-muted-foreground focus:outline-hidden focus:ring-0 disabled:opacity-50"
          />
          {isStreaming ? (
            <button
              type="button"
              onClick={() => {
                setArmedFor(null);
                onInterrupt?.();
              }}
              disabled={isInterrupting || !onInterrupt}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-destructive text-destructive-foreground transition-colors hover:bg-destructive/90 disabled:opacity-50"
              title={t("aiChatInput.stopResponse")}
              aria-label={t("aiChatInput.stopResponse")}
              data-testid="ai-chat-stop"
            >
              {isInterrupting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Square className="h-3.5 w-3.5" />
              )}
            </button>
          ) : (
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!value.trim() || disabled}
              data-testid="ai-chat-send"
              aria-label={t("aiChatInput.send")}
              title={t("aiChatInput.send")}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          )}
        </div>
        {armed && isStreaming && (
          <p data-testid="ai-chat-armed" role="status" className="px-1 pt-1 text-xs text-muted-foreground">
            {t("aiChatInput.armed")}
          </p>
        )}
        {bottomSlot}
      </div>
    </div>
  );
}
