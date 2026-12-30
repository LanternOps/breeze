import '@testing-library/jest-dom';
import { configure } from '@testing-library/dom';
import '@/lib/i18n';

// The default of one second is too short on a slow CI machine: correct tests failed
// at random there. `testTimeout` in vitest.config.ts leaves room for several waits.
configure({ asyncUtilTimeout: 5_000 });

// jsdom has no scrolling implementation. A server-render test has no window at all.
if (typeof window !== 'undefined') window.scrollTo = () => {};
// Nor a layout to hit-test.
if (typeof document !== 'undefined') document.elementsFromPoint = () => [];
