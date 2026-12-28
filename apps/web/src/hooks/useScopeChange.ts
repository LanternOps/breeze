import { useEffect, useRef } from "react";
import { orgScopeKey, useOrgScope } from "./useOrgScope";

/**
 * Calls `onChange` when the organization at the top changes from one resolved
 * choice to another. The first resolution after a cold load is not a change,
 * and neither is a passing loading or error state between two equal choices.
 */
export function useScopeChange(onChange: () => void): void {
  const scope = useOrgScope();
  const key = scope.ready ? orgScopeKey(scope) : null;
  const lastKey = useRef(key);
  const callback = useRef(onChange);
  callback.current = onChange;
  useEffect(() => {
    if (key === null) return;
    const changed = lastKey.current !== null && lastKey.current !== key;
    lastKey.current = key;
    if (changed) callback.current();
  }, [key]);
}
