/**
 * #10427 (W08 Task 2) — the post-turn promise linter.
 *
 * Wisp has said "Ask me to check back in about 5–10 minutes" after a tool that
 * dispatched nothing, and "I'll update or close that concern" without calling
 * a tool. This scans the finished reply for first-person commitments and
 * matches each against what this turn's tool results actually show
 * (`TurnEvidence`, built by `turnEvidence.ts`). A commitment with no backing
 * evidence yields one fixed, server-written correction line per class.
 *
 * Deliberately narrow, because a false correction is worse than a missed one:
 *  - a commitment is first person, future or completed ("I'll", "I will",
 *    "I've", "I have", "I'm going to") or a completed passive ("has been",
 *    "have been") within a few words of a verb in a known class;
 *  - an offer ("I can check back if you'd like", "you could schedule a scan")
 *    is not a commitment, nor is anything conditional on the user's say-so;
 *  - a step the user is first asked to call for is an offer: "tell me his
 *    office days and I'll schedule a check", "Ask me to uninstall it. I'll send
 *    it through …". Only a future step, and never one promised for now or
 *    claimed as done;
 *  - negations ("I will not follow up") are skipped;
 *  - a completed passive ("the scan has been queued") counts only when the
 *    turn tried a dispatch or called no tool at all: after a read-only call
 *    ("KB5034441 has been installed on 12 devices") it is a status report, and
 *    one with a time reference ("restarted 3 times since Monday") is a device
 *    fact either way;
 *  - a step that still needs approval ("which requires your approval") is a
 *    proposal, not a claim;
 *  - quoted (`>`) lines and fenced code are ignored.
 *
 * Pure: no I/O, no imports, so it is cheap to run before `done`.
 */

export type TurnEvidence = {
  /** A check-in was scheduled this turn, or a list call returned one that already exists. */
  checkInScheduled: boolean;
  /** A watch was created this turn, or a list call returned one that already exists. */
  watchCreated: boolean;
  /** A specialist was launched this turn; its report posts back to the thread on its own. */
  specialistLaunched: boolean;
  /** Dispatch-class tools that came back with evidence (an id) this turn. */
  dispatched: string[];
  /** Approval cards or intents raised this turn, or a step that waited for one. */
  pendingApprovals: number;
  /** An assessment was admitted, coalesced or upgraded this turn. */
  assessmentQueued: boolean;
  /** A concern was raised or changed this turn. */
  concernChanged: boolean;
  /** Tool calls this turn, of any kind (a passive claim after reads is a status report). */
  toolCalls: number;
  /** A dispatch-class tool was called this turn, whatever came back. */
  dispatchAttempted: boolean;
};

export type PromiseClass = 'follow_up' | 'dispatched' | 'concern';

export const FOLLOW_UP_CORRECTION = 'Correction: no follow-up is scheduled. Ask me to schedule a check-in, or set a watch.';
export const DISPATCH_CORRECTION = 'Correction: nothing was confirmed as dispatched this turn.';
export const CONCERN_CORRECTION = 'Correction: that concern was not changed this turn.';

const CORRECTIONS: Record<PromiseClass, string> = {
  follow_up: FOLLOW_UP_CORRECTION,
  dispatched: DISPATCH_CORRECTION,
  concern: CONCERN_CORRECTION,
};

/** Fixed report order, so two runs over the same text read the same. */
const CLASS_ORDER: readonly PromiseClass[] = ['follow_up', 'dispatched', 'concern'];

/** First-person commitments. Apostrophes are normalised to `'` before matching. */
const FIRST_PERSON = String.raw`\b(?:i'll|i will|i've|i have|i'm going to|i am going to)`;
/** Completed passive ("the scan has been queued"); dispatch class only. */
const PASSIVE = String.raw`\b(?:has|have) been`;
/** Up to three words between the marker and the verb ("I'll go ahead and check back"). */
const GAP = String.raw`((?:\s+[\w'-]+){0,3}?)`;

const FOLLOW_UP_VERBS = String.raw`(?:check(?:ing)? back|follow(?:ing)?[ -]up|let you know|remind(?:ing)?)`;
const DISPATCH_VERBS = String.raw`(?:queue[ds]?|sen[dt]|schedul(?:e|ed)|reboot(?:ed)?|restart(?:ed)?|install(?:ed)?|dispatch(?:ed)?)`;
const CONCERN_VERBS = String.raw`(?:updat(?:e|ed)|clos(?:e|ed)|resolv(?:e|ed)|dismiss(?:ed)?|snooz(?:e|ed))`;

const FOLLOW_UP_RE = new RegExp(`${FIRST_PERSON}${GAP}\\s+${FOLLOW_UP_VERBS}\\b`, 'gi');
const DISPATCH_RE = new RegExp(`${FIRST_PERSON}${GAP}\\s+${DISPATCH_VERBS}\\b`, 'gi');
const DISPATCH_PASSIVE_RE = new RegExp(`${PASSIVE}(\\s+\\w+ly)?\\s+${DISPATCH_VERBS}\\b`, 'i');
const CONCERN_RE = new RegExp(`${FIRST_PERSON}${GAP}\\s+${CONCERN_VERBS}(?:\\s+[\\w'-]+){0,3}?\\s+concerns?\\b`, 'gi');

/** A word in the gap that turns the commitment around. */
const NEGATION_RE = /\b(?:not|never|no)\b|n't\b/i;
/** The sentence leaves the action to the user's say-so: an offer, not a promise. */
const OFFER_RE = /\bif (?:you(?:'d| would)? (?:like|want|prefer|approve)|needed|that helps)\b|\b(?:once|after|when) you approve\b|\bwith your approval\b|\b(?:requires?|needs?) (?:your )?approval\b|\bwant me to\b|\bwould you like\b|\b(?:shall|should) i\b/i;
/** "Let me know when he's in, or tell me his days and" — what follows waits for the user's answer. */
const INVITED_RE = /\b(?:(?:let|tell|give|send|ask) me|say (?:so|when|yes|the word))\b.*\band(?: then)?\s*$/i;
/** "Ask me to uninstall it." — the next sentence may describe what asking would do. */
const ASK_ME_TO_RE = /(?:^|[*:)]\s*)(?:(?:just|or) )?(?:ask|tell) me to\b/i;
/** That next sentence is about the same step only when it points back at it ("I'll send it …"). */
const POINTS_BACK_RE = /^\s+(?:it|that|this|them|one)\b/i;
/** Promised for now, so it waits for nobody. */
const IMMEDIATE_RE = /\b(?:now|right away|straight away|immediately|at once|already)\b/i;
/** "I've queued it" claims something happened; only "I'll queue it" can be an offer. */
const COMPLETED_RE = /^i(?:'ve| have)\b/i;
/** A time reference makes a passive a historical fact about the device. */
const HISTORY_RE = /\b(?:\d+\s+times?|times|ago|since|last|recently|yesterday|earlier|previously|already|before)\b/i;

function lintableText(text: string): string {
  return text
    .replace(/[‘’ʼ]/g, "'")
    .replace(/```[\s\S]*?(?:```|$)/g, '\n')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n');
}

/** Sentences line by line, each with the one before it on the same line. */
function sentences(text: string): Array<{ sentence: string; previous: string | undefined }> {
  return text.split(/\n+/).flatMap((line) => line
    .split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s !== '')
    .map((sentence, i, all) => ({ sentence, previous: all[i - 1] })));
}

/**
 * Does the sentence commit to a step of this class? Every commitment in it is
 * judged on its own, so an offer never covers for a promise beside it.
 * `askedFor`: the sentence before invited the user to ask for the step.
 */
function committed(re: RegExp, sentence: string, askedFor = false): boolean {
  for (const m of sentence.matchAll(re)) {
    if (NEGATION_RE.test(m[1] ?? '')) continue;
    const after = sentence.slice(m.index + m[0].length);
    const offered = INVITED_RE.test(sentence.slice(0, m.index)) || (askedFor && POINTS_BACK_RE.test(after));
    if (offered && !COMPLETED_RE.test(m[0]) && !IMMEDIATE_RE.test(after)) continue;
    return true;
  }
  return false;
}

function classesIn(sentence: string, previous: string | undefined, lintPassive: boolean): PromiseClass[] {
  if (OFFER_RE.test(sentence)) return [];
  const out: PromiseClass[] = [];
  if (committed(FOLLOW_UP_RE, sentence)) out.push('follow_up');
  const passiveClaim = lintPassive && DISPATCH_PASSIVE_RE.test(sentence) && !HISTORY_RE.test(sentence);
  if (committed(DISPATCH_RE, sentence, previous !== undefined && ASK_ME_TO_RE.test(previous)) || passiveClaim) {
    out.push('dispatched');
  }
  if (committed(CONCERN_RE, sentence)) out.push('concern');
  return out;
}

function backed(cls: PromiseClass, evidence: TurnEvidence): boolean {
  switch (cls) {
    case 'follow_up':
      return evidence.checkInScheduled || evidence.watchCreated || evidence.specialistLaunched;
    case 'dispatched':
      return evidence.dispatched.length > 0 || evidence.pendingApprovals > 0 || evidence.assessmentQueued;
    case 'concern':
      return evidence.concernChanged;
  }
}

export function lintTurnPromises(
  assistantText: string,
  evidence: TurnEvidence,
): { corrections: string[]; classes: PromiseClass[] } {
  const found = new Set<PromiseClass>();
  const lintPassive = evidence.dispatchAttempted || evidence.toolCalls === 0;
  for (const { sentence, previous } of sentences(lintableText(assistantText))) {
    for (const cls of classesIn(sentence, previous, lintPassive)) found.add(cls);
  }
  const classes = CLASS_ORDER.filter((cls) => found.has(cls) && !backed(cls, evidence));
  return { corrections: classes.map((cls) => CORRECTIONS[cls]), classes };
}
