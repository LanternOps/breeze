import { startUndoClock, UNDO_MS, type UndoClock } from '../../lib/undoClock';
import { registerSignOutPressedHook } from '../../stores/logoutHooks';

export { UNDO_MS };

/** What Undo calls; false = too late, the request is on its way. */
export type UndoSend = (() => boolean) & {
  /** For the message that offers Undo (`showToast({ clock })`): it goes when the request does. */
  clock: UndoClock;
};

/**
 * Sends a request once its time for Undo is over, or at once when the page goes
 * away or the person signs out before that: they confirmed it, so a reload must
 * not drop it, and after the sign-out the server would refuse it.
 */
export function sendAfterUndo(send: (leaving: boolean) => unknown): UndoSend {
  const clock = startUndoClock(UNDO_MS);
  let leaving = false;
  const onLeave = () => {
    leaving = true;
    clock.finish();
  };
  window.addEventListener('pagehide', onLeave);
  const unregister = registerSignOutPressedHook(onLeave);
  clock.onEnd((undone) => {
    window.removeEventListener('pagehide', onLeave);
    unregister();
    if (!undone) void send(leaving);
  });
  return Object.assign(() => clock.cancel(), { clock });
}
