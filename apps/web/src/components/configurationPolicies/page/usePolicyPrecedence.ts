import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchPolicyPrecedence, type PolicyPrecedence } from './precedenceApi';

/**
 * The policy's "outranked on N devices" answer (#12472). null = unknown: not
 * loaded yet, or the read failed or came back malformed (`failed`). The page
 * then shows no count at all, never a zero.
 *
 * `reload` drops the old answer at once (it describes the policy before the
 * change) and reads again. Only the newest read may land, so a slow first
 * read cannot overwrite the one taken after a change.
 */
export function usePolicyPrecedence(policyId: string | undefined): {
  precedence: PolicyPrecedence | null;
  /** The last read failed; stays true while the next one is on its way. */
  failed: boolean;
  reload: () => Promise<void>;
} {
  const [precedence, setPrecedence] = useState<PolicyPrecedence | null>(null);
  const [failed, setFailed] = useState(false);
  const req = useRef(0);
  const load = useCallback(async () => {
    const mine = ++req.current;
    if (!policyId) return;
    try {
      const next = await fetchPolicyPrecedence(policyId);
      if (mine !== req.current) return;
      setPrecedence(next);
      setFailed(next === null);
    } catch (err) {
      console.warn('[configuration policies] precedence read failed', err);
      if (mine !== req.current) return;
      setPrecedence(null);
      setFailed(true);
    }
  }, [policyId]);
  const reload = useCallback(() => {
    setPrecedence(null);
    return load();
  }, [load]);
  // A different policy starts from unknown: another policy's answer is never shown.
  useEffect(() => {
    setFailed(false);
    void reload();
  }, [reload]);
  return { precedence, failed, reload };
}
