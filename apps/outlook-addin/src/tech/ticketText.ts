/**
 * What of an email goes into a ticket. The customer's words always go in
 * whole; where the server takes less, the text itself says where it was cut,
 * so a colleague who reads the ticket in Breeze knows that more exists.
 */

/** `fromEmailSchema` in apps/api/src/routes/officeAddin/schemas.ts. */
export const SUBJECT_MAX = 255;
export const DESCRIPTION_MAX = 100_000;
/** `draftSchema.bodyText`. */
export const DRAFT_BODY_MAX = 200_000;
/** A linked comment holds 100,000 characters with its From and Subject lines,
 *  and the server cuts a longer one without a word. */
export const LINK_BODY_MAX = 98_000;

const MARKER_ROOM = 120;

export interface TextCut {
  kept: number;
  total: number;
}

const count = (n: number): string => n.toLocaleString('en-US');

/** The first `max` characters, never half of a surrogate pair. */
export function firstCharacters(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** The email, or as much of it as fits into `max` with a line that says so. */
export function fitEmail(bodyText: string, max: number): { text: string; cut: TextCut | null } {
  const email = bodyText.trim();
  if (email.length <= max) return { text: email, cut: null };
  const kept = firstCharacters(email, max - MARKER_ROOM);
  const cut = { kept: kept.length, total: email.length };
  return {
    text: `${kept}\n\n[The email was cut here: ${count(cut.kept)} of ${count(cut.total)} characters.]`,
    cut,
  };
}

/** The summary on top, the whole email below it; just the email without one. */
export function ticketDescription(
  bodyText: string,
  summary: string | null,
): { text: string; cut: TextCut | null } {
  const top = summary?.trim();
  if (!top) return fitEmail(bodyText, DESCRIPTION_MAX);
  if (!bodyText.trim()) return { text: firstCharacters(top, DESCRIPTION_MAX), cut: null };
  const head = `Summary:\n${firstCharacters(top, DESCRIPTION_MAX / 2)}\n\nEmail:\n`;
  const email = fitEmail(bodyText, DESCRIPTION_MAX - head.length);
  return { text: head + email.text, cut: email.cut };
}

/** A summary put above what the technician already wrote, or null without room. */
export function summaryAbove(summary: string, written: string): string | null {
  const text = `Summary:\n${summary.trim()}\n\n${written}`;
  return text.length <= DESCRIPTION_MAX ? text : null;
}

export function cutNote(cut: TextCut): string {
  return `This email has ${count(cut.total)} characters. Breeze takes the first ${count(cut.kept)}; the text says where it was cut.`;
}
