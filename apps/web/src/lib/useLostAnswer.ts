import { useOutcomeCheck, type NoticeState } from '../hooks/useOutcomeCheck';
import { ActionError } from './runAction';
import { isUnknownOutcome } from './unknownOutcome';

export type { LookForIt } from '../hooks/useOutcomeCheck';

/** `err` of a `runAction` says that nobody knows whether the server did it. Pair it with `suppressErrorToast: isUnknownOutcome`. */
export const isLostAnswer = (err: unknown): boolean =>
  err instanceof ActionError && isUnknownOutcome(err.status, err.code, err.body);

export type LostAnswerState = NoticeState;

/**
 * After a request that makes something got no answer: reads the list that would
 * show the result, and holds the button until that read has come back. The part
 * of `useOutcomeCheck` that a form with a list behind it needs; drawn by
 * `LostAnswerNotice`.
 */
export function useLostAnswer() {
  const { state, waiting, saved, content, begin, press, lookAgain, clear } = useOutcomeCheck();
  return { state, waiting, saved, content, begin, press, lookAgain, clear };
}

export type LostAnswer = ReturnType<typeof useLostAnswer>;
