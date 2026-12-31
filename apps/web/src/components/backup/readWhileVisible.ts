/** `reads` further reads, each `everyMs` after the one before it was answered. */
export type ReadPace = readonly { reads: number; everyMs: number }[];

const READ_LIMIT_MS = 60_000;

/**
 * Reads something again until it has ended: one read at a time, none while the
 * browser tab is hidden, at the paces given, and no longer than they say. A
 * tab that was hidden goes on where it stood, so a long absence ends nothing.
 *
 * `read` answers null for "not yet", and once there is nothing more to wait for
 * what is then to be done: it is not done any more after the stop. A read that
 * throws, or that takes longer than a minute, counts as "not yet". `onGiveUp` is called when the last pace is used up.
 * Returns the stop, for the effect or the page that started it.
 */
export function readWhileVisible({ read, pace, onGiveUp }: {
  read: () => Promise<(() => void) | null>;
  pace: ReadPace;
  onGiveUp: () => void;
}): () => void {
  let stopped = false;
  let reading = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let count = 0;
  let dueAt = 0;

  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  };
  /** What the next read waits for; undefined when there is none left. */
  const wait = (): number | undefined => {
    let before = 0;
    for (const { reads, everyMs } of pace) {
      before += reads;
      if (count < before) return everyMs;
    }
    return undefined;
  };
  const arm = () => {
    clearTimeout(timer);
    if (stopped || reading || document.hidden) return;
    timer = setTimeout(() => void next(), Math.max(0, dueAt - Date.now()));
  };
  const plan = () => {
    const ms = wait();
    if (ms === undefined) {
      stop();
      onGiveUp();
      return;
    }
    dueAt = Date.now() + ms;
    arm();
  };
  const next = async () => {
    reading = true;
    count += 1;
    let limit: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<never>((_resolve, reject) => {
      limit = setTimeout(() => reject(new Error('no answer within a minute')), READ_LIMIT_MS);
    });
    const whenEnded = await Promise.race([read(), tooLong]).catch((err: unknown) => {
      console.error('[readWhileVisible] read:', err);
      return null;
    });
    clearTimeout(limit);
    reading = false;
    if (stopped) return;
    if (whenEnded) {
      stop();
      whenEnded();
    } else plan();
  };
  function onVisibility() {
    arm();
  }

  document.addEventListener('visibilitychange', onVisibility);
  plan();
  return stop;
}
