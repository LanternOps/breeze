import '@testing-library/jest-dom';
import { configure, getConfig } from '@testing-library/dom';
import { beforeAll } from 'vitest';
import '@/lib/i18n';

// The default of one second is too short on a slow CI machine: correct tests failed
// at random there. `testTimeout` in vitest.config.ts leaves room for several waits.
configure({ asyncUtilTimeout: 5_000 });

// findBy and waitFor return after one timer of 0 ms. React runs the effects of what it has just drawn in a
// `setImmediate`, which can come later on a busy machine. A test then typed into a field before the effect that
// resets the field on opening, and lost its text. One more turn, still inside the wait, lets those effects run.
// In `beforeAll`, because importing Testing Library's React half in the test file sets its own wrapper.
const realSetImmediate = globalThis.setImmediate; // A test may install fake timers.
beforeAll(() => {
  const { asyncWrapper } = getConfig();
  configure({
    asyncWrapper: (wait) => asyncWrapper(async () => {
      const result = await wait();
      await new Promise<void>((resolve) => { realSetImmediate(resolve); });
      return result;
    }),
  });
});

// jsdom has no scrolling implementation. A server-render test has no window at all.
if (typeof window !== 'undefined') window.scrollTo = () => {};
// Nor a layout to hit-test.
if (typeof document !== 'undefined') document.elementsFromPoint = () => [];
