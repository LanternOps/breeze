const MIN_WORDS = 3;
const MAX_LENGTH = 300;

/** Each one marks text that was written for a machine or a log. */
const INTERNAL_MARKS: readonly RegExp[] = [
  /[\r\n\t]/,
  // Code, JSON, SQL and markup punctuation.
  /[{}[\]<>=`\\|$]/,
  // snake_case, SCREAMING_SNAKE.
  /\w_\w/,
  // Dotted names, paths, hosts and addresses: `devices.execute`, `10.0.0.1`.
  /[\w-]\.[\w-]/,
  /@|:\/\/|\w\/\w+\//,
  // camelCase.
  /\b[a-z]+[A-Z]/,
  // UUIDs and other long hexadecimal ids.
  /\b[0-9a-f]{8}-[0-9a-f]{4}-/i,
  /\b(?=[0-9a-f]*\d)[0-9a-f]{12,}\b/i,
  // Database and runtime errors.
  /\b(?:sql|sqlstate|postgres\w*|redis|constraint|(?:duplicate|foreign|primary|unique) key|null value|relation|column|tuple|deadlock|serializ\w+|rollback|row-level|exception|stack trace|undefined|econn\w+)\b/i,
];

/**
 * Whether a server text can be shown to a person as it is: a short sentence
 * without ids, code names or database words. When in doubt it answers false.
 */
export function isUserFacingSentence(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length <= MAX_LENGTH
    && /^\p{Lu}/u.test(trimmed)
    && trimmed.split(/\s+/).length >= MIN_WORDS
    && !INTERNAL_MARKS.some((mark) => mark.test(trimmed));
}
