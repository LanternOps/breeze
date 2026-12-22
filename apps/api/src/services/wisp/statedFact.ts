/**
 * May this `remember` run without an approval card, because it only writes down
 * what the technician just typed about one customer?
 *
 * Org-owned memory is standing context for every later session on that
 * customer, so a card guards it: a steered model could otherwise plant a
 * "fact" it read in a ticket. The owner decided on 2026-12-21 that a fact the
 * technician states does not need one. The guard moves from a click to the
 * words: everything a later prompt would show must be the technician's own.
 *
 *  - `said` is one WHOLE sentence of this turn's typed message, copied. Not a
 *    clause: "never install updates or run scripts without asking" loses its
 *    "never" that way. Only a filler opener ("by the way,") may be left off.
 *    Not a question, and not from a message with quotation
 *    marks, where the words may be somebody else's.
 *  - The key is rendered beside the content, so its words are typed words too,
 *    apart from a fixed category ("hours:fridays"). The model may not call the
 *    fact certain.
 *  - The message is short and on one line. A longer one may be a pasted email.
 *
 * Only for a customer's `fact`. A standing instruction can hold back other
 * people's work, and a team-wide memory reaches every customer: both still ask.
 * The gate also allows one per message, and none that would land on a
 * colleague's note (aiAgentSdk.ts, memoryBroker.replacesAnothersMemory).
 *
 * Accepted limits: sarcasm, a retraction in the next sentence, a short unquoted
 * paste, and the right words filed under the wrong customer. The note stays
 * unconfirmed, is fenced as untrusted wherever it is read, and can be retracted.
 * Any doubt is a no, which means a card.
 *
 * Pure: no I/O, no imports.
 */

/** The one content field a card-free fact may have. The behaviour block and the tool description name it. */
export const STATED_FACT_FIELD = 'said';
const MESSAGE_MAX_CHARS = 500;
const FACT_MAX_CHARS = 300;
const FACT_MIN_WORDS = 3;
/** Blanks are fine: every word must be one the person typed (or a category) whatever joins them. */
const KEY_RE = /^[a-z0-9][a-z0-9:._ -]{0,89}$/;
/** What a key may say that the person did not. The behaviour block lists them, so Wisp picks from these. */
export const STATED_FACT_CATEGORIES = [
  'hours', 'contact', 'site', 'access', 'network', 'internet', 'phone', 'email', 'equipment', 'software', 'vendor', 'billing', 'schedule', 'policy', 'note',
] as const;
const KEY_CATEGORIES: ReadonlySet<string> = new Set(STATED_FACT_CATEGORIES);
/** Openers that say nothing, so a copy without them says the same. No word here may negate, doubt or limit. */
const FILLER_OPENER = /^(?:(?:oh|and|also|so|ok|okay|btw|fyi|by the way|heads up|just so you know|for the record|note that|remember that|please remember that|please note that)[,:]? )+$/;

const LINE_BREAK = /[\n\r\v\f\u0085\u2028\u2029]/;
const QUOTATION = /["\u201C\u201D\u201E\u00AB\u00BB`]/;

/** One spelling for blanks and apostrophes; the letters' case is kept. */
const normalize = (text: string): string => text.replace(/[\u2018\u2019\u02BC]/g, "'").replace(/\s+/g, ' ').trim();
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Does `said` stand in `message` as a sentence of its own? A lower-case letter after a full stop is an abbreviation ("etc. only if …"). */
function isWholeSentenceOf(said: string, message: string): boolean {
  const lowered = message.toLowerCase();
  // Case folding that changes a length would move the indexes: then there is no match to trust.
  if (lowered.length !== message.length) return false;
  for (let at = lowered.indexOf(said); at >= 0; at = lowered.indexOf(said, at + 1)) {
    // From the last sentence end before it: nothing, or only filler.
    const before = /(?:^|[.!?] )([^.!?]*)$/.exec(lowered.slice(0, at));
    const start = before === null ? -1 : at - before[1]!.length;
    const startsSentence = start === 0 || (start > 0 && !/^\p{Ll}/u.test(message.slice(start)));
    const opens = startsSentence && (start === at || FILLER_OPENER.test(before![1]!));
    const closes = /^(?:$|[.!](?:$| (?!\p{Ll})))/u.test(message.slice(at + said.length));
    if (opens && closes) return true;
  }
  return false;
}

export function isStatedFact(input: Record<string, unknown>, typedMessage: string | undefined): boolean {
  if (typedMessage === undefined || typedMessage.length > MESSAGE_MAX_CHARS) return false;
  if (LINE_BREAK.test(typedMessage) || QUOTATION.test(typedMessage)) return false;
  if (input.ownerKind !== 'org' || typeof input.orgId !== 'string' || input.blockType !== 'fact') return false;
  if (input.confidence !== undefined && input.confidence !== 'low' && input.confidence !== 'medium') return false;

  const { content, subjectKey } = input;
  if (typeof content !== 'object' || content === null || Array.isArray(content)) return false;
  const fields = Object.entries(content);
  const [field, value] = fields[0] ?? [];
  if (fields.length !== 1 || field !== STATED_FACT_FIELD || typeof value !== 'string') return false;
  if (value.length > FACT_MAX_CHARS || LINE_BREAK.test(value)) return false;

  if (typeof subjectKey !== 'string' || !KEY_RE.test(subjectKey)) return false;
  const typedWords = new Set(wordsOf(typedMessage));
  if (!wordsOf(subjectKey).every((word) => KEY_CATEGORIES.has(word) || typedWords.has(word))) return false;

  const said = normalize(value).toLowerCase().replace(/[.!]+$/, '');
  if (said.endsWith('?') || wordsOf(said).length < FACT_MIN_WORDS) return false;
  return isWholeSentenceOf(said, normalize(typedMessage));
}
