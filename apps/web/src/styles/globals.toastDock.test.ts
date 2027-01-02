import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'globals.css'), 'utf8');

// #14085: while a dock tool is open (DockShell stamps data-toast-dock on
// <html>), the toast stack must not sit over the dock's composer and Send.
// Wide: beside the 400px dock. Narrow (the dock spans the screen): at the
// top, under the app header and the dock's bar with its close button, with the
// same room at both sides (#14905).
describe('globals.css toast anchor with the dock open', () => {
  it('moves the stack left of the 400px dock when there is room beside it', () => {
    const rule = css.match(/html\[data-toast-dock\]\s*\{[^}]*\}/);
    expect(rule, 'expected an html[data-toast-dock] rule').not.toBeNull();
    expect(rule![0]).toMatch(/--breeze-toast-right:\s*calc\(400px \+ 1\.5rem\)/);
  });

  it('below 768px puts the stack at the top, clear of the close button', () => {
    const block = css.match(/@media \(max-width: 767\.98px\)\s*\{\s*html\[data-toast-dock\]\s*\{([^}]*)\}/);
    expect(block, 'expected a narrow html[data-toast-dock] rule').not.toBeNull();
    expect(block![1]).toMatch(/--breeze-toast-top:\s*7\.5rem/);
    expect(block![1]).toMatch(/--breeze-toast-bottom:\s*auto/);
    expect(block![1]).toMatch(/--breeze-toast-right:\s*1\.5rem/);
    expect(block![1]).not.toMatch(/--breeze-toast-left/);
  });
});

// #14316: an open shared Drawer (stamps data-toast-drawer) puts the stack at
// the top right at every width, below the drawer header, clear of its footer.
// The rule must come after the dock and rail rules so it wins when two apply.
describe('globals.css toast anchor with a drawer open', () => {
  it('moves the stack to the top right at every width', () => {
    const rule = css.match(/html\[data-toast-drawer\]\s*\{([^}]*)\}/);
    expect(rule, 'expected an html[data-toast-drawer] rule').not.toBeNull();
    // 7rem, not the header's 4.5rem: a drawer whose close is blocked shows a
    // reason bar under the header (to about 94px, more when it wraps), and the
    // stack must start below it.
    expect(rule![1]).toMatch(/--breeze-toast-top:\s*7rem/);
    expect(rule![1]).toMatch(/--breeze-toast-bottom:\s*auto/);
    expect(rule![1]).toMatch(/--breeze-toast-right:\s*1\.5rem/);
    expect(rule![1]).toMatch(/--breeze-toast-left:\s*auto/);
  });

  it('is declared after the dock and rail rules', () => {
    const at = css.indexOf('html[data-toast-drawer]');
    expect(at).toBeGreaterThan(css.lastIndexOf('html[data-toast-dock]'));
    expect(at).toBeGreaterThan(css.lastIndexOf('html[data-toast-rail]'));
  });
});
