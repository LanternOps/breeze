import { useEffect, useMemo, useRef, useState } from 'react';
import { WISP_MENTIONS_TEXT_MAX, type WispMention } from '@breeze/shared';
import { findWispMentions } from '@/lib/wispLinksApi';
import { mentionIndex, type MentionIndex } from '../ai/mentionIndex';

const NONE: WispMention[] = [];

/**
 * The devices, tickets and customers named in what Wisp wrote, for turning
 * the names into links. Each text is looked up once; what is found is kept for
 * the thread, so a name already known is a link while a later reply still
 * streams. Pass finished texts only. A failed lookup leaves plain names, which
 * is how the page read before, so it is logged and never shown; its texts go
 * with the next lookup.
 */
export function useWispMentions(threadId: string | null, texts: readonly string[]): MentionIndex {
  const [held, setHeld] = useState<{ threadId: string; mentions: WispMention[] } | null>(null);
  const read = useRef<{ threadId: string | null; texts: Set<string> }>({ threadId: null, texts: new Set() });

  useEffect(() => {
    if (threadId === null) return;
    if (read.current.threadId !== threadId) read.current = { threadId, texts: new Set() };
    const done = read.current.texts;
    const batch: string[] = [];
    let size = 0;
    // Newest first: if a long history overflows one request, what is on screen wins.
    for (const text of [...texts].reverse()) {
      if (text.trim() === '' || done.has(text)) continue;
      if (size + text.length + 1 > WISP_MENTIONS_TEXT_MAX) break;
      batch.unshift(text);
      size += text.length + 1;
    }
    if (batch.length === 0) return;
    for (const text of batch) done.add(text);
    findWispMentions(threadId, batch.join('\n'))
      .then((found) => {
        if (read.current.threadId !== threadId || found.length === 0) return;
        setHeld((prev) => {
          const known = new Map((prev?.threadId === threadId ? prev.mentions : NONE).map((m) => [m.name, m]));
          for (const m of found) known.set(m.name, m);
          return { threadId, mentions: [...known.values()] };
        });
      })
      .catch((err: unknown) => {
        for (const text of batch) done.delete(text);
        console.warn('[useWispMentions] looking up names failed; they stay plain text', err);
      });
  }, [threadId, texts]);

  const mentions = held && held.threadId === threadId ? held.mentions : NONE;
  return useMemo(() => mentionIndex(mentions), [mentions]);
}
