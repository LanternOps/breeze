/**
 * AI-run helpdesk loop W01 (#4176, W00 C4): was an AI draft sent as written,
 * or edited first? Pure: no table is read and nothing is written. The callers
 * (`sendTicketDraft`, `consumeResolutionDraft` in ticketService.ts) stamp the
 * result on the draft row in the same statement that consumes it.
 *
 * The edit test is deliberately narrow: only line endings and the outer
 * whitespace are normalised, because the web composer re-posts trimmed text
 * and a textarea round-trip can turn LF into CRLF. Anything else, including a
 * case-only change, is an edit. A small edit can reverse a meaning, so
 * `sent_edited` never counts as graduation evidence whatever its similarity.
 */

export type DraftSendClassification =
  | { outcome: 'sent_unedited'; editSimilarity: null }
  | { outcome: 'sent_edited'; editSimilarity: number };

export function normalizeDraftText(s: string): string {
  return s.replace(/\r\n?/g, '\n').trim();
}

function tokens(s: string): string[] {
  return normalizeDraftText(s).toLowerCase().split(/\s+/u).filter(Boolean);
}

function grams(words: string[], size: 1 | 2): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 0; i + size <= words.length; i++) {
    // A space cannot occur inside a token (tokens split on whitespace), so it
    // is a safe separator.
    const key = size === 1 ? words[i]! : `${words[i]} ${words[i + 1]}`;
    out.set(key, (out.get(key) ?? 0) + 1);
  }
  return out;
}

function total(m: Map<string, number>): number {
  let n = 0;
  for (const v of m.values()) n += v;
  return n;
}

/**
 * Sørensen–Dice coefficient over multisets of lower-cased word bigrams of the
 * normalised texts (unigrams when either side has fewer than 2 words),
 * rounded to 3 decimals, 0..1. Linear in the input length. Two empty texts
 * score 1.
 */
export function draftEditSimilarity(draft: string, sent: string): number {
  const a = tokens(draft);
  const b = tokens(sent);
  if (a.length === 0 && b.length === 0) return 1;
  const size: 1 | 2 = a.length < 2 || b.length < 2 ? 1 : 2;
  const ga = grams(a, size);
  const gb = grams(b, size);
  const denom = total(ga) + total(gb);
  if (denom === 0) return 0;
  let overlap = 0;
  for (const [key, count] of ga) {
    const other = gb.get(key);
    if (other) overlap += Math.min(count, other);
  }
  return Math.round((2 * overlap / denom) * 1000) / 1000;
}

export function classifyDraftSend(draft: string, sent: string): DraftSendClassification {
  if (normalizeDraftText(draft) === normalizeDraftText(sent)) {
    return { outcome: 'sent_unedited', editSimilarity: null };
  }
  return { outcome: 'sent_edited', editSimilarity: draftEditSimilarity(draft, sent) };
}
