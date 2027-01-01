import { confirmEnded, confirmStarted } from '../../store/approvalsSlice';

type Action = ReturnType<typeof confirmStarted> | ReturnType<typeof confirmEnded>;

/**
 * Runs the prompt for the face or finger with `id` marked as being confirmed,
 * so that no other request takes its page behind the prompt. The mark ends
 * with the prompt, however it ends. An approve it led to has been dispatched
 * by then and holds the page itself.
 */
export async function whileConfirming(
  dispatch: (action: Action) => unknown,
  id: string,
  run: () => Promise<void>,
): Promise<void> {
  dispatch(confirmStarted(id));
  try {
    await run();
  } finally {
    dispatch(confirmEnded(id));
  }
}
