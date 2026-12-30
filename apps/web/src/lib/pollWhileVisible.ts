/**
 * `setInterval` for reads that only feed the screen: a hidden tab does not poll,
 * and one that missed a poll catches up once when it is shown again. `due` is how
 * many intervals that one call stands for. Returns the function that stops it.
 *
 * Not for a poll that does something while hidden, such as the bell's chime.
 */
export function pollWhileVisible(poll: (due: number) => void, intervalMs: number): () => void {
  let due = 0;
  let timer: ReturnType<typeof setInterval>;
  const restart = () => {
    clearInterval(timer);
    timer = setInterval(() => {
      due += 1;
      pollIfDue();
    }, intervalMs);
  };
  const pollIfDue = () => {
    if (due === 0 || document.hidden) return;
    const intervals = due;
    due = 0;
    restart(); // a hidden tab's timer runs late, and would poll again right after the catch-up
    poll(intervals);
  };
  restart();
  document.addEventListener('visibilitychange', pollIfDue);
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', pollIfDue);
  };
}
