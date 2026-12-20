// Reserve the interval before awaiting the update so concurrent frames on
// this connection cannot all write. Terminal writes never use this throttle.
const nextWrite = new Map<string, number>();
const MAX_KEYS = 5_000;
const WRITE_INTERVAL_MS = 10_000;

export function reserveVerificationProgress(commandId: string, agentId: string, now: number): boolean {
  const key = `${commandId}:${agentId}`;
  if ((nextWrite.get(key) ?? 0) > now) return false;
  if (nextWrite.size >= MAX_KEYS) {
    for (const [id, until] of nextWrite) {
      if (until <= now) nextWrite.delete(id);
    }
    if (nextWrite.size >= MAX_KEYS) return false;
  }
  nextWrite.set(key, now + WRITE_INTERVAL_MS);
  return true;
}

export function releaseVerificationProgress(commandId: string | null, agentId?: string): void {
  if (!commandId) return;
  const prefix = `${commandId}:`;
  if (agentId !== undefined) {
    nextWrite.delete(prefix + agentId);
    return;
  }
  for (const key of nextWrite.keys()) {
    if (key.startsWith(prefix)) nextWrite.delete(key);
  }
}

export function resetVerificationProgressThrottle(): void {
  nextWrite.clear();
}
