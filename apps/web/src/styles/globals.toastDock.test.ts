import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'globals.css'), 'utf8');

// #14085: while a dock tool is open (DockShell stamps data-toast-dock on
// <html>), the toast stack must not sit over the dock's composer and Send.
// Wide: beside the 400px dock. Narrow (the dock spans the screen): at the
// top, under the app header and clear of the dock's close button.
describe('globals.css toast anchor with the dock open', () => {
  it('moves the stack left of the 400px dock when there is room beside it', () => {
    const rule = css.match(/html\[data-toast-dock\]\s*\{[^}]*\}/);
    expect(rule, 'expected an html[data-toast-dock] rule').not.toBeNull();
    expect(rule![0]).toMatch(/--breeze-toast-right:\s*calc\(400px \+ 1\.5rem\)/);
  });

  it('below 768px puts the stack at the top, clear of the close button', () => {
    const block = css.match(/@media \(max-width: 767\.98px\)\s*\{\s*html\[data-toast-dock\]\s*\{([^}]*)\}/);
    expect(block, 'expected a narrow html[data-toast-dock] rule').not.toBeNull();
    expect(block![1]).toMatch(/--breeze-toast-top:\s*4\.5rem/);
    expect(block![1]).toMatch(/--breeze-toast-bottom:\s*auto/);
    expect(block![1]).toMatch(/--breeze-toast-right:\s*3\.5rem/);
    expect(block![1]).toMatch(/--breeze-toast-left:\s*1rem/);
  });
});
