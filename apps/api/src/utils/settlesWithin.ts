/**
 * Whether `work` has ended after at most `ms`. It is not stopped: a queue call
 * that waits for Redis still goes through later. Rejects when `work` rejects in
 * time; a later rejection is swallowed, so handle it on `work` itself.
 */
export async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try {
    return await Promise.race([work.then(() => true as const), late]);
  } finally {
    clearTimeout(timer);
  }
}
