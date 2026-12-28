import { useEffect, useMemo, useRef, useState } from 'react';
import { WISP_MENTIONS_TEXT_MAX, type WispMention } from '@breeze/shared';
import { findWispMentions } from '@/lib/wispLinksApi';
import { mentionIndex, type MentionIndex } from '../ai/mentionIndex';

const NONE: WispMention[] = [];
/** Lookups a text gets before its names stay plain text for this thread. */
const MAX_TRIES = 3;

type Read = { threadId: string | null; done: Set<string>; failed: Map<string, number> };
const nothingRead = (threadId: string | null): Read => ({ threadId, done: new Set(), failed: new Map() });

/**
 * The devices, tickets and customers named in what Wisp wrote, for turning
 * the names into links. Each text is looked up once; what is found is kept for
 * the thread, so a name already known is a link while a later reply still
 * streams. Pass finished texts only. A failed lookup leaves plain names, which
 * is how the page read before, so it is logged and never shown; its texts go
 * with the next new text, never on their own: this runs on every piece of a
 * streaming reply.
 */
export function useWispMentions(threadId: string | null, texts: readonly string[]): MentionIndex {
  const [held, setHeld] = useState<{ threadId: string; mentions: WispMention[] } | null>(null);
  const read = useRef<Read>(nothingRead(null));

  useEffect(() => {
    if (threadId === null) return;
    if (read.current.threadId !== threadId) read.current = nothingRead(threadId);
    const { done, failed } = read.current;
    // Too long for any request, or tried often enough: plain text.
    const open = texts.filter((text) => text.trim() !== '' && !done.has(text)
      && text.length < WISP_MENTIONS_TEXT_MAX && (failed.get(text) ?? 0) < MAX_TRIES);
    if (open.every((text) => failed.has(text))) return;
    const batch: string[] = [];
    let size = 0;
    // Newest first: if a long history overflows one request, what is on screen wins.
    for (const text of open.reverse()) {
      if (size + text.length + 1 > WISP_MENTIONS_TEXT_MAX) break;
      batch.unshift(text);
      size += text.length + 1;
    }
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
        for (const text of batch) {
          done.delete(text);
          failed.set(text, (failed.get(text) ?? 0) + 1);
        }
        console.warn('[useWispMentions] looking up names failed; they stay plain text', err);
      });
  }, [threadId, texts]);

  const mentions = held && held.threadId === threadId ? held.mentions : NONE;
  return useMemo(() => mentionIndex(mentions), [mentions]);
}
