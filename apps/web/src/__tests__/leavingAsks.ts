import { confirmLeave } from '@/lib/unsavedWork';

/** Whether a link, Back or code that leaves the page now would ask about unsaved work (`lib/unsavedWork.ts`). */
export function leavingAsks(): boolean {
  // Put back by hand: restoring a spy would take the test's own one away.
  const { confirm } = window;
  window.confirm = () => false;
  try {
    return !confirmLeave();
  } finally {
    window.confirm = confirm;
  }
}
