import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import AllowlistReachConfirm from './AllowlistReachConfirm';
import { readAllowlistRisk, type AllowlistRisk, type DeviceImpact } from './allowlistReach';

export type AllowlistQuestion = {
  /** The software policy the action puts in front of devices: null = none; undefined = could not be read. */
  softwarePolicyId: string | null | undefined;
  /** Read again by Retry. null = could not be read. */
  readImpact: () => Promise<DeviceImpact | null>;
  /** Names the action on the confirm button. */
  confirmLabel: string;
};

type Pending = AllowlistQuestion & { risk: AllowlistRisk; impact: DeviceImpact | null };

/** "At least 0" says nothing: treat it as unreadable rather than as nobody. */
const usable = (impact: DeviceImpact | null) => (impact && impact.atLeast && impact.count === 0 ? null : impact);
const reachesNobody = (impact: DeviceImpact | null) => !!impact && impact.count === 0 && !impact.atLeast;

/**
 * #3381: asks before a default-deny software allowlist reaches devices.
 * `confirm` resolves true to go ahead (at once when there is nothing to ask),
 * false when the user cancels. The caller mounts `dialog`.
 */
export function useAllowlistConfirm(): {
  confirm: (question: AllowlistQuestion) => Promise<boolean>;
  dialog: ReactNode;
} {
  const [pending, setPending] = useState<Pending | null>(null);
  const [retrying, setRetrying] = useState(false);
  const resolver = useRef<((go: boolean) => void) | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);

  const settle = useCallback((go: boolean) => {
    const resolve = resolver.current;
    resolver.current = null;
    busy.current = false;
    if (mounted.current) setPending(null);
    resolve?.(go);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      settle(false);
    };
  }, [settle]);

  const confirm = useCallback(async (question: AllowlistQuestion) => {
    // A second press while the first is still being read or asked does nothing.
    if (busy.current) return false;
    if (question.softwarePolicyId === null) return true;
    busy.current = true;
    const risk: AllowlistRisk | null = question.softwarePolicyId === undefined
      ? { uninstalls: true, unread: true, name: null, titles: null }
      : await readAllowlistRisk(question.softwarePolicyId);
    const impact = risk ? usable(await question.readImpact()) : null;
    if (!mounted.current) return false;
    if (!risk || reachesNobody(impact)) {
      busy.current = false;
      return true;
    }
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
      setPending({ ...question, risk, impact });
    });
  }, []);

  const retry = async () => {
    if (!pending) return;
    setRetrying(true);
    const impact = usable(await pending.readImpact());
    if (!mounted.current) return;
    setRetrying(false);
    if (reachesNobody(impact)) settle(true);
    else setPending((current) => (current ? { ...current, impact } : current));
  };

  const dialog = pending ? (
    <AllowlistReachConfirm
      risk={pending.risk}
      impact={pending.impact}
      confirmLabel={pending.confirmLabel}
      retrying={retrying}
      onRetry={() => void retry()}
      onConfirm={() => settle(true)}
      onClose={() => settle(false)}
    />
  ) : null;

  return { confirm, dialog };
}
