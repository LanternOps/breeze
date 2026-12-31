/**
 * One concern as one line a person can read on a lock screen: the subject's
 * name, then the problem, cut at a word and never mid-specification. Shared by
 * every post Wisp sends on its own (morning brief, digest, first look, nudge), so
 * they name the same thing the same way (docs/agents/wisp-experience.md rule 12).
 *
 * What may appear: Wisp's own summary, and the name of a device or an
 * organization as the grant's live ceiling resolves it (#11428). A ticket,
 * quote or alert is never NAMED here. The summary is free text, though, so a
 * title Wisp quoted in it does get through: this is not a filter.
 */
import { CONCERN_SEVERITIES, type Concern, type ConcernSubjectKind, type WispEntityKind } from '@breeze/shared';
import { captureException } from '../sentry';
import { createEntityResolver, isResolveFailure } from './entityRefs';
import type { GrantCeiling } from './grantAuthority';

/** The problem text, in code points with the ellipsis (#11428; was 40). */
const PROBLEM_MAX = 90;
/** The subject name that may lead a line. */
const LABEL_MAX = 40;
/** `buildWispNudgePush` clips a push body at 120 code points, so a body is built to fit it. */
export const LOCK_SCREEN_BODY_MAX = 120;
/** `buildWispNudgePush` clips a push title at 60 code points. */
export const LOCK_SCREEN_TITLE_MAX = 60;

/** Only these subjects may be named: their own names are safe on a lock screen. */
const NAMED_SUBJECTS: Partial<Record<ConcernSubjectKind, WispEntityKind>> = { device: 'device', org: 'organization' };

const severityRank = (c: Pick<Concern, 'severity'>) => CONCERN_SEVERITIES.indexOf(c.severity);

/** The order lines are shown in: highest severity first, then the most recently updated. */
export const byUrgency = (a: Pick<Concern, 'severity' | 'updatedAt'>, b: Pick<Concern, 'severity' | 'updatedAt'>): number =>
  severityRank(b) - severityRank(a) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

const flatten = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * At most `max` code points, the ellipsis included, cut back to the last whole
 * word (a single word longer than half the room is cut where it falls).
 */
export function cutAtWord(s: string, max: number): string {
  const chars = [...s];
  if (chars.length <= max) return s;
  const head = chars.slice(0, max - 1).join('');
  const space = head.lastIndexOf(' ');
  const wordEndsAtCut = chars[max - 1] === ' ';
  const cut = wordEndsAtCut || space < head.length / 2 ? head : head.slice(0, space);
  return `${cut.replace(/[\s,;:–—-]+$/u, '')}…`;
}

/** The summary's first sentence, without its full stop. A `.` inside `v0.127.0` or `2.5` does not end one. */
function firstSentence(summary: string): string {
  const flat = flatten(summary);
  const end = /[.!?](?=\s|$)/.exec(flat);
  const sentence = end ? flat.slice(0, end.index + 1) : flat;
  return sentence.replace(/\.$/, '');
}

/** Whether the summary opens with the name as a whole word (`web-10 …` does not open with `web-1`). */
function leadsWith(summary: string, name: string): boolean {
  const s = flatten(summary).toLocaleLowerCase();
  const n = name.toLocaleLowerCase();
  return s.startsWith(n) && !/^[\p{L}\p{N}_-]/u.test(s.slice(n.length));
}

/** `<subject name>: <problem>`, or the problem alone when the summary already leads with the name. */
export function concernLine(c: Pick<Concern, 'summary'>, label: string | undefined): string {
  const problem = cutAtWord(firstSentence(c.summary), PROBLEM_MAX);
  if (!label || leadsWith(c.summary, label)) return problem;
  return `${cutAtWord(label, LABEL_MAX)}: ${problem}`;
}

const NUDGE_TITLE_PREFIX = 'Wisp: ';

/** The title of a nudge about one concern (#12942): its line, cut at a word to what a lock screen shows. */
export function concernNudgeTitle(c: Pick<Concern, 'summary'>, label: string | undefined): string {
  return NUDGE_TITLE_PREFIX + cutAtWord(concernLine(c, label), LOCK_SCREEN_TITLE_MAX - NUDGE_TITLE_PREFIX.length);
}

/** As many whole lines as fit a lock screen, most urgent first; a first line too long on its own is cut at a word. */
export function joinForLockScreen(lines: [string, ...string[]]): string {
  let body = '';
  for (const line of lines) {
    const next = body ? `${body} · ${line}` : line;
    if ([...next].length > LOCK_SCREEN_BODY_MAX) break;
    body = next;
  }
  return body || cutAtWord(lines[0], LOCK_SCREEN_BODY_MAX);
}

/**
 * Each concern's subject name, by concern id, read through the ceiling-checked
 * entity resolver. A refusal or a failed read leaves that concern without a
 * name, not the post unsent.
 */
export async function concernSubjectNames(
  ceiling: GrantCeiling,
  concerns: ReadonlyArray<Pick<Concern, 'id' | 'subject'>>,
  area: string,
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const named = concerns.filter((c) => NAMED_SUBJECTS[c.subject.kind]);
  if (named.length === 0) return names;
  const resolve = createEntityResolver({ ceiling });
  for (const c of named) {
    try {
      const entity = await resolve({ kind: NAMED_SUBJECTS[c.subject.kind]!, id: c.subject.id });
      if (!isResolveFailure(entity)) names.set(c.id, entity.label);
    } catch (error) {
      console.warn(`[${area}] subject name read failed; the line goes without it`, { grantId: ceiling.grantId, concernId: c.id, error });
      captureException(error, undefined, { grantId: ceiling.grantId, concernId: c.id, area });
    }
  }
  return names;
}
