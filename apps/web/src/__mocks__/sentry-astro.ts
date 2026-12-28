// Stub for `@sentry/astro` under vitest. The setup file loads i18n, which
// imports Sentry, so the real SDK would load once per test file. Tests that
// assert on reporting mock the module themselves.

const scope = {
  setTag() {},
  setContext() {},
  captureException() {},
  clearBreadcrumbs() {},
};

export const captureException = () => '';
export const captureMessage = () => '';
export const withScope = (callback: (s: typeof scope) => void) => callback(scope);
export const getIsolationScope = () => scope;
export const getReplay = () => undefined;
