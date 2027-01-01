import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { focusMainAfterPageChange } from './mainFocus';

const main = () => document.querySelector('main')!;
const load = () => document.dispatchEvent(new Event('astro:page-load'));
/** What the router does: the new page is swapped in, and then it is loaded. */
const change = () => {
  document.dispatchEvent(new Event('astro:after-swap'));
  load();
};
let stop: () => void;

beforeEach(() => {
  document.body.innerHTML = '<nav><a href="/devices">Devices</a></nav><main id="main-content" tabindex="-1"><input></main>';
  window.history.replaceState(null, '', '/devices/1');
  stop = focusMainAfterPageChange();
});
afterEach(() => {
  stop();
  document.body.innerHTML = '';
});

describe('focus after a change of page', () => {
  it('goes to <main> when it is on no control, and the page does not scroll', () => {
    const scrolled: unknown[] = [];
    main().focus = (options) => { scrolled.push(options); HTMLElement.prototype.focus.call(main(), options); };
    change();
    expect(document.activeElement).toBe(main());
    expect(scrolled).toEqual([{ preventScroll: true }]);
  });

  it.each(['a', 'input'])('stays on the control that has it (%s)', (selector) => {
    const control = document.querySelector<HTMLElement>(selector)!;
    document.dispatchEvent(new Event('astro:after-swap'));
    control.focus();
    load();
    expect(document.activeElement).toBe(control);
  });

  it('stays at the top when a page is loaded as a whole: the first Tab finds the skip link', () => {
    load();
    expect(document.activeElement).toBe(document.body);
  });

  it('is left to an open dialog', () => {
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true"></div>');
    change();
    expect(document.activeElement).toBe(document.body);
  });

  it('is left to the new flow that gives it to its time field', () => {
    window.history.replaceState(null, '', '/flows/new#from=@abc');
    change();
    expect(document.activeElement).toBe(document.body);
    window.history.replaceState(null, '', '/flows/new');
    change();
    expect(document.activeElement).toBe(main());
  });

  it('a page without the frame is left alone', () => {
    main().remove();
    expect(change).not.toThrow();
    expect(document.activeElement).toBe(document.body);
  });
});

describe('the frame', () => {
  const source = readFileSync(join(process.cwd(), 'src/layouts/DashboardLayout.astro'), 'utf8');

  it('has the skip link before every other part', () => {
    const body = source.slice(source.indexOf('<Layout '));
    expect(body.match(/<([A-Z]\w+) client:/)?.[1]).toBe('SkipLink');
  });

  it('has a <main> that the link and the script can focus', () => {
    const tag = source.match(/<main [^>]*>/)![0];
    expect(tag).toContain('id={MAIN_ID}');
    expect(tag).toContain('tabindex="-1"');
  });
});
