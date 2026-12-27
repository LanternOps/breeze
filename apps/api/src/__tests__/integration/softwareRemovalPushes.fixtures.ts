/**
 * A removal pushes its uninstalls after its transaction committed, so the push
 * may still hold a command for a moment when the route has answered. A test
 * that reads or claims the commands next waits for it with `pushesSettled`.
 * Mock the database module with the tracker (the import is hoisted):
 *
 *   vi.mock('../../db', async (importOriginal) =>
 *     (await import('./softwareRemovalPushes.fixtures')).trackPushes(await importOriginal()));
 */
import type * as Database from '../../db';

const REMOVAL_PUSH = 'software removal push';
let running: Promise<unknown>[] = [];

export function trackPushes(actual: typeof Database): typeof Database {
  return {
    ...actual,
    runAfterDbContextCommit: (label: string, work: () => unknown) => {
      if (label !== REMOVAL_PUSH) return actual.runAfterDbContextCommit(label, work);
      let settle = () => {};
      running.push(new Promise<void>((resolve) => { settle = resolve; }));
      return actual.runAfterDbContextCommit(label, async () => {
        try {
          await work();
        } finally {
          settle();
        }
      });
    },
  };
}

/** Every push registered so far has ended. Call it after a request that committed: one that rolled back never pushes. */
export async function pushesSettled(): Promise<void> {
  const waiting = running;
  running = [];
  await Promise.all(waiting);
}

/** Stops waiting for the pushes registered so far. For a test whose transaction was rolled back: they never run, so waiting for them never ends. */
export function forgetPushes(): void {
  running = [];
}

/** The response, once the pushes its request registered have ended. */
export async function afterPushes(response: Response | Promise<Response>): Promise<Response> {
  const res = await response;
  if (res.ok) await pushesSettled();
  return res;
}
