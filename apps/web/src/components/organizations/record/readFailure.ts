import { loadErrorFromThrown, type LoadError } from '@/components/shared/states';
import { textForPeople } from '@/lib/failedAnswerText';

/** Why a read of the record failed, as the state parts draw it; its message only when the server wrote one for a person. */
export function readFailure(err: unknown): LoadError | null {
  const error = loadErrorFromThrown(err);
  return error && { ...error, message: textForPeople(error.message) };
}
