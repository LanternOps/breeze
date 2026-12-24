import { ENGLISH, type ViewerStrings } from './types';

/** A text whose catalog is only known where it is shown. */
export type ViewerText = (strings: ViewerStrings) => string;

/**
 * An error that can reach the operator. A string is shown as it is: the text of
 * the API or the agent. `message` is English in both cases, for the log.
 */
export class ViewerTextError extends Error {
  readonly text: string | ViewerText;

  constructor(text: string | ViewerText) {
    super(resolveText(text, ENGLISH));
    this.name = 'ViewerTextError';
    this.text = text;
  }
}

export function resolveText(text: string | ViewerText, strings: ViewerStrings): string {
  // The text of an API reply is not checked: String() is what `new Error()` makes of anything else.
  return typeof text === 'function' ? text(strings) : String(text);
}

/** What a server said, or `fallback` when it said nothing: a missing, empty or blank text. */
export function serverTextOr<Fallback>(text: string | null | undefined, fallback: Fallback): string | Fallback {
  return text == null || (typeof text === 'string' && text.trim() === '') ? fallback : text;
}

/** What to show for something that was thrown. */
export function errorText(err: unknown, strings: ViewerStrings): string {
  if (err instanceof ViewerTextError) return resolveText(err.text, strings);
  return err instanceof Error ? err.message : String(err);
}
