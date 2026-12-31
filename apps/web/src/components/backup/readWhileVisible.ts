/** `reads` further reads, each `everyMs` after the one before it was answered. */
export type ReadPace = readonly { reads: number; everyMs: number }[];

/**
 * Reads something again until it has ended: one read at a time, none while the
 * browser tab is hidden, at the paces given, and no longer than they say. A
 * tab that was hidden goes on where it stood, so a long absence ends nothing.
 *
 * `read` answers true once there is nothing more to wait for; one that throws
 * counts as "not yet". `onGiveUp` is called when the last pace is used up.
 * Returns the stop, for the effect or the page that started it.
 */
export function readWhileVisible({ read, pace, onGiveUp }: {
  read: () => Promise<boolean>;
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
    const ended = await read().catch((err: unknown) => {
      console.error('[readWhileVisible] read:', err);
      return false;
    });
    reading = false;
    if (stopped) return;
    if (ended) stop();
    else plan();
  };
  function onVisibility() {
    arm();
  }

  document.addEventListener('visibilitychange', onVisibility);
  plan();
  return stop;
}
