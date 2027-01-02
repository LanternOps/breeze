import { getOrgScope } from '@/hooks/useOrgScope';
import type { RunActionOptions } from '@/lib/runAction';

const chosenOrg = (): string => {
  const { scope, orgId } = getOrgScope();
  return orgId ?? `${scope}`;
};

/**
 * Taken when an action starts: whether the header still stands on the
 * organization it was started in. After a change its outcome would read as one
 * of the new organization, so nothing is said of it any more.
 */
export function startedInOrg(): () => boolean {
  const started = chosenOrg();
  return () => chosenOrg() === started;
}

/** The options of `runAction`, with its own messages kept to the organization of the start. */
export function saidOnlyWhile<T>(stays: () => boolean, options: RunActionOptions<T>): RunActionOptions<T> {
  const { successMessage, suppressErrorToast } = options;
  return {
    ...options,
    successMessage: (result) => {
      if (!stays() || !successMessage) return '';
      return typeof successMessage === 'function' ? successMessage(result) : successMessage;
    },
    suppressErrorToast: (...answer) => !stays() || (suppressErrorToast?.(...answer) ?? false),
  };
}
