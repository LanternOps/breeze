import type { WispMention } from '@breeze/shared';
import { splitByMentions, type MentionIndex } from '../ai/mentionIndex';

/** A one-tap reply under Wisp's last message. */
export type NextMove = { kind: 'accept' } | { kind: 'about'; name: string };

const ABOUT_MAX = 2;
/** A yes/no offer, the way Wisp is told to end a reply. English only: in another language there is just no "yes" chip. */
const OFFER = /^(?:do you )?(?:want me to|would you like me to|should i|shall i)\b/i;
/** "…, or look at the processes first?" is a choice; "yes" would not answer it. */
const CHOICE = /,\s*or\b|\bor should i\b/i;

/** "It needs your approval.", "That's read-only.": a note on the offer before it, not a new thought. */
const NOTE = /^(?:it|that|this)(?:['’]s| is| needs| takes| will| would)\b[^?]{0,80}$/i;

function closingOffer(reply: string): string | null {
  const sentences = reply.trim().split(/(?<=[.!?:])\s+|\n+/);
  let last = sentences.pop() ?? '';
  if (NOTE.test(last)) last = sentences.pop() ?? '';
  return last.endsWith('?') && OFFER.test(last) && !CHOICE.test(last) ? last : null;
}

function named(text: string, index: MentionIndex): WispMention[] {
  const seen = new Map<string, WispMention>();
  for (const part of splitByMentions(text, index)) {
    if (typeof part !== 'string' && part.kind !== 'organization') seen.set(part.name, part);
  }
  return [...seen.values()];
}

/**
 * What the technician is likely to say next, read off the reply itself: yes to
 * its closing offer, or more about another thing it named. No model call and
 * nothing invented, so a chip can only point at something real.
 */
export function nextMoves(reply: string, index: MentionIndex): NextMove[] {
  const offer = closingOffer(reply);
  const moves: NextMove[] = offer ? [{ kind: 'accept' }] : [];
  const things = named(reply, index);
  if (things.length < 2) return moves;
  const offered = new Set(offer ? named(offer, index).map((m) => m.name) : []);
  for (const { name } of things.filter((t) => !offered.has(t.name)).slice(0, ABOUT_MAX)) moves.push({ kind: 'about', name });
  return moves;
}
