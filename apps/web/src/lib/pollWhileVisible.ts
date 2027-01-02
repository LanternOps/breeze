/**
 * `setInterval` for reads that only feed the screen: a hidden tab does not poll,
 * and one that missed a poll catches up once when it is shown again. `due` is how
 * many intervals that one call stands for. Returns the function that stops it.
 *
 * Not for a poll that does something while hidden, such as the bell's chime.
 */
export function pollWhileVisible(poll: (due: number) => void, intervalMs: number): () => void {
  let last = Date.now();
  let carried = 0; // time already waited towards the next interval
  const run = () => {
    if (document.hidden) return;
    // A timer can fire a hair early and the clock can be set back: count at least one interval.
    const elapsed = Math.max(Date.now() - last, intervalMs) + carried;
    last = Date.now();
    carried = elapsed % intervalMs;
    clearInterval(timer); // a late timer must not poll again right after a catch-up
    timer = setInterval(run, intervalMs);
    poll(Math.floor(elapsed / intervalMs));
  };
  const onVisibilityChange = () => {
    if (Math.abs(Date.now() - last) >= intervalMs) run();
  };
  let timer = setInterval(run, intervalMs);
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
