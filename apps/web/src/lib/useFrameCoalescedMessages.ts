import { useEffect, useState } from 'react';

type StreamedRow = { id: string; isStreaming?: boolean };

/**
 * The messages to draw while an answer streams: growth of the streaming last
 * message shows at most once per animation frame, because each render parses
 * the whole answer again. Any other change (a new row, the end of the answer,
 * another conversation) shows in the same render.
 */
export function useFrameCoalescedMessages<T extends StreamedRow>(messages: T[]): T[] {
  const [shown, setShown] = useState(messages);
  const last = messages.at(-1);
  const growing = last?.isStreaming === true && messages.length === shown.length && last.id === shown.at(-1)?.id;

  useEffect(() => {
    if (shown === messages) return;
    if (!growing) {
      setShown(messages);
      return;
    }
    const frame = requestAnimationFrame(() => setShown(messages));
    return () => cancelAnimationFrame(frame);
  }, [messages, shown, growing]);

  return growing ? shown : messages;
}
