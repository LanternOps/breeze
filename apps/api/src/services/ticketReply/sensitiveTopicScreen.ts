/**
 * The deterministic "always a human" screen for AI-authored ticket replies
 * (AI-run helpdesk loop W06, #4176; spec section 4.4 "Always a human").
 *
 * Pure: no DB, no I/O. It decides whether a reply must go to a person because
 * the requester is unverified, the topic is sensitive, or a merged
 * multi-requester ticket would leak a device name. The screen can add a hold
 * and can never remove one: a false positive only costs a human a look, so
 * holding is the safe direction. Substring matching and a squashed view
 * (punctuation and spaces removed) are deliberate over-matches for that reason.
 */
import { isVerifiedRequesterVerification, type TicketReplyHoldCode } from '@breeze/shared';
import { SENSITIVE_TOPIC_TERMS } from './sensitiveTopicTerms';

export const SENSITIVE_TOPIC_CATEGORIES = [
  'credentials',
  'mfa',
  'account_access',
  'mail_forwarding',
  'payment',
  'purchase',
  'legal',
  'complaint',
  'security_settings',
  'unscreened_script',
] as const;
export type SensitiveTopicCategory = (typeof SENSITIVE_TOPIC_CATEGORIES)[number];

export interface AlwaysHumanScreenInput {
  subject: string;
  body: string;
  latestCustomerMessage: string | null;
  draft: string;
  /** tickets.requester_verification (W00 C5). */
  requesterVerification: string | null;
  /** Distinct requester parties across the ticket and tickets merged into it. */
  requesterPartyCount: number;
  /** Display names and hostnames of the ticket's devices. */
  deviceNames: readonly string[];
  /** The reply run's own flag. */
  runFlaggedSensitive?: boolean;
}

/** Normalise text for matching: invisible chars out, diacritics stripped, lowercase, quotes and whitespace unified. */
export function normalizeForScreen(text: string): string {
  return text
    // Every format character (zero-width space/joiners, word joiner, BOM,
    // soft hyphen, direction marks, invisible operators, \u2026), plus the two
    // invisible letters-in-all-but-name that are not Cf.
    .replace(/[\p{Cf}\u034F\u180E]/gu, '')
    // Quotes first: NFKD would turn U+00B4 into a space plus a combining acute.
    .replace(/[\u2019\u2018\u00B4`]/g, "'")
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/ı/g, 'i')
    .replace(/ß/g, 'ss')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim();
}

function squash(normalised: string): string {
  return normalised.replace(/[^\p{L}\p{N}]/gu, '');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface CompiledTerm {
  category: Exclude<SensitiveTopicCategory, 'unscreened_script'>;
  /** Set for `=` terms. */
  bounded: RegExp | null;
  /** Normalised substring, for unbounded terms. */
  substring: string | null;
  /** Squashed term, for unbounded terms with at least 6 letters. */
  squashed: string | null;
}

const COMPILED: readonly CompiledTerm[] = (() => {
  const out: CompiledTerm[] = [];
  for (const [category, byLang] of Object.entries(SENSITIVE_TOPIC_TERMS)) {
    for (const terms of Object.values(byLang)) {
      for (const raw of terms) {
        const cat = category as CompiledTerm['category'];
        if (raw.startsWith('=')) {
          const term = raw.slice(1);
          out.push({
            category: cat,
            bounded: new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(term)}(?![\\p{L}\\p{N}])`, 'u'),
            substring: null,
            squashed: null,
          });
        } else {
          const letters = (raw.match(/\p{L}/gu) ?? []).length;
          out.push({ category: cat, bounded: null, substring: raw, squashed: letters >= 6 ? squash(raw) : null });
        }
      }
    }
  }
  return out;
})();

const MIN_LETTERS_FOR_SCRIPT_CHECK = 20;
const NON_LATIN_SHARE_LIMIT = 0.2;

const LATIN = /\p{Script=Latin}/u;

/** One text whose letters are mostly in a script the term lists cannot read. */
function mostlyUncoveredScript(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length < MIN_LETTERS_FOR_SCRIPT_CHECK) return false;
  const nonLatin = letters.filter((ch) => !LATIN.test(ch)).length;
  return nonLatin / letters.length > NON_LATIN_SHARE_LIMIT;
}

/** A word that mixes Latin and non-Latin letters: a lookalike ("p\u0430ssword" with a Cyrillic \u0430) the lists would miss. */
function hasMixedScriptWord(text: string): boolean {
  // Split on whitespace only, after removing the invisible characters the
  // matcher removes: a lookalike split by format characters or punctuation
  // ("p\u200B\u0430\u200Bssword", "p.\u0430.ssword") is still one token here.
  for (const word of text.replace(/[\p{Cf}\u034F\u180E]/gu, '').split(/\s+/u)) {
    const letters = word.match(/\p{L}/gu);
    if (!letters || letters.length < 2) continue;
    const latin = letters.some((ch) => LATIN.test(ch));
    if (latin && letters.some((ch) => !LATIN.test(ch))) return true;
  }
  return false;
}

/**
 * Each text is judged on its own, so a long Latin text beside it cannot
 * dilute a text the lists cannot read; the whole set is judged too, so
 * several short texts that are each under the letter minimum still count.
 */
function hasUncoveredScript(texts: readonly string[]): boolean {
  return texts.some((t) => mostlyUncoveredScript(t) || hasMixedScriptWord(t)) || mostlyUncoveredScript(texts.join(' '));
}

function matchCategories(texts: readonly string[], customerTexts: readonly string[]): SensitiveTopicCategory[] {
  const found = new Set<SensitiveTopicCategory>();
  for (const text of texts) {
    const n = normalizeForScreen(text);
    if (!n) continue;
    const sq = squash(n);
    for (const t of COMPILED) {
      if (found.has(t.category)) continue;
      if (t.bounded) {
        if (t.bounded.test(n)) found.add(t.category);
      } else if (t.substring !== null && (n.includes(t.substring) || (t.squashed !== null && sq.includes(t.squashed)))) {
        found.add(t.category);
      }
    }
  }
  if (hasUncoveredScript(customerTexts)) found.add('unscreened_script');
  return [...found].sort();
}

/** Sorted, de-duplicated categories found in `texts` (every text is treated as customer-authored for the script check). For audit. */
export function sensitiveTopicCategories(texts: readonly string[]): SensitiveTopicCategory[] {
  return matchCategories(texts, texts);
}

/** The text-only part, in the shape W07 consumes, plus the optional ticket body. */
export function screenReplyForSensitiveTopics(input: {
  ticketSubject: string;
  ticketBody?: string;
  latestCustomerText: string;
  replyContent: string;
  runFlaggedSensitive?: boolean;
}): { sensitive: boolean; matched: SensitiveTopicCategory[] } {
  const customer = [input.ticketSubject, input.ticketBody ?? '', input.latestCustomerText];
  // The draft is script-checked too: a reply the lists cannot read goes to a
  // person. Deliberately, that includes a reply whose disclosure line is in a
  // script outside the seven screened languages: holding is the safe direction.
  const all = [...customer, input.replyContent];
  const matched = matchCategories(all, all);
  return { sensitive: matched.length > 0 || input.runFlaggedSensitive === true, matched };
}

/** The full "always a human" decision. Precedence: unverified requester, sensitive topic, multi-requester device naming. */
export function screenReplyAlwaysHuman(
  input: AlwaysHumanScreenInput,
): Extract<TicketReplyHoldCode, 'reply_requester_unverified' | 'reply_sensitive_topic' | 'reply_multi_requester_ticket'> | null {
  if (!isVerifiedRequesterVerification(input.requesterVerification)) return 'reply_requester_unverified';

  const { sensitive } = screenReplyForSensitiveTopics({
    ticketSubject: input.subject,
    ticketBody: input.body,
    latestCustomerText: input.latestCustomerMessage ?? '',
    replyContent: input.draft,
    runFlaggedSensitive: input.runFlaggedSensitive,
  });
  if (sensitive) return 'reply_sensitive_topic';

  if (input.requesterPartyCount > 1) {
    const draft = normalizeForScreen(input.draft);
    for (const name of input.deviceNames) {
      const n = normalizeForScreen(name);
      if (n && draft.includes(n)) return 'reply_multi_requester_ticket';
    }
  }
  return null;
}
