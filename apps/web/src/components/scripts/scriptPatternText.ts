import type { TFunction } from 'i18next';
import { BASIC_SCRIPT_PATTERNS, STRICT_SCRIPT_PATTERNS, strictScriptPatternExplanation } from '@breeze/shared';

/**
 * What the page says for a dangerous pattern. The scanner, the server and the
 * device know a pattern by its English description, and that is what a page
 * keeps and sends. Only the text that a person reads comes from here.
 *
 * Patterns that share a description (bash and sh) share the text of the first.
 */
const idsByDescription = (patterns: readonly { id: string; description: string }[]) =>
  new Map([...patterns].reverse().map(({ id, description }) => [description, id]));

const STRICT_IDS = idsByDescription(STRICT_SCRIPT_PATTERNS);
const ALL_IDS = new Map([...idsByDescription(BASIC_SCRIPT_PATTERNS), ...STRICT_IDS]);

/** The pattern by its name; one of an older or newer server as that server words it. */
export function scriptPatternName(t: TFunction<never>, description: string): string {
  const id = ALL_IDS.get(description);
  if (id === undefined) return description;
  return t(/* i18n-dynamic */ `scripts:scriptPatterns.name.${id}`, { defaultValue: description });
}

/** What the pattern means, for the ones a person may acknowledge. */
export function scriptPatternExplanation(t: TFunction<never>, description: string): string | undefined {
  const id = STRICT_IDS.get(description);
  if (id === undefined) return undefined;
  return t(/* i18n-dynamic */ `scripts:scriptPatterns.explanation.${id}`, { defaultValue: strictScriptPatternExplanation(description) ?? '' });
}
