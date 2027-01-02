/**
 * An answer that got lost often belongs to a server that is slow, not down: the
 * row can come a moment after the first look. "Not there" is said after a second
 * one. A file of its own, so that tests need not wait.
 */
export const SECOND_LOOK_MS = 3_000;
