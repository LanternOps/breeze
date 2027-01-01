import { useEffect } from 'react';

// While a shared Drawer or Dialog is open, move the global toast stack to the
// top right (#14316). The stack normally sits bottom-right and would cover the
// footer's actions for as long as it stays, or until it is dismissed. The placement rule lives in styles/globals.css
// next to the dock rule (html[data-toast-drawer]). Same shape as
// toastRailOffset.ts: a separate module from Toast.tsx so suites that mock the
// toast bus wholesale are unaffected.

const DRAWER_ATTR = 'data-toast-drawer';

// Refcounted so a nested or remounting overlay does not clear it early.
let holders = 0;

export function useToastDrawerOffset(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    holders += 1;
    document.documentElement.setAttribute(DRAWER_ATTR, '');
    return () => {
      holders -= 1;
      if (holders <= 0) {
        holders = 0;
        document.documentElement.removeAttribute(DRAWER_ATTR);
      }
    };
  }, [open]);
}
