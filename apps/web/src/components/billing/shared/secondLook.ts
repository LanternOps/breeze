/**
 * After an answer that never came the server may still be at work, so "it is not
 * there" is said only when a read this long after the loss has not found it either.
 */
export const SECOND_LOOK_MS = 3_000;
