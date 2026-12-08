// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { installDropGuard } from './dropGuard';

/** Fire dragover and drop carrying `types` on `target`; say which were cancelled. */
function dropOn(target: Element, types: string[]): { over: boolean; drop: boolean } {
  const fire = (type: 'dragover' | 'drop') => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { types, files: [] } });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { over: fire('dragover'), drop: fire('drop') };
}

describe('installDropGuard', () => {
  let remove: () => void;
  beforeEach(() => {
    document.body.innerHTML = `
      <input id="field" />
      <textarea id="box"></textarea>
      <div contenteditable="true"><p><span id="inside">x</span></p></div>
      <div id="plain"><a id="link" href="#">a</a></div>`;
    remove = installDropGuard();
  });
  afterEach(() => {
    remove();
    document.body.innerHTML = '';
  });
  const el = (id: string) => document.getElementById(id)!;

  it.each(['field', 'box', 'inside'])('text dragged into an editable (%s) is left to the browser', (id) => {
    expect(dropOn(el(id), ['text/plain'])).toEqual({ over: false, drop: false });
    expect(dropOn(el(id), ['text/uri-list', 'text/plain'])).toEqual({ over: false, drop: false });
  });

  it.each(['field', 'box', 'inside'])('a file dropped on an editable (%s) is cancelled', (id) => {
    expect(dropOn(el(id), ['Files'])).toEqual({ over: true, drop: true });
    expect(dropOn(el(id), ['text/uri-list', 'Files'])).toEqual({ over: true, drop: true });
  });

  it('anything dropped outside an editable is cancelled', () => {
    expect(dropOn(el('link'), ['text/uri-list'])).toEqual({ over: true, drop: true });
    expect(dropOn(el('plain'), ['text/plain'])).toEqual({ over: true, drop: true });
    expect(dropOn(document.body, ['Files'])).toEqual({ over: true, drop: true });
  });

  it('a second install is a no-op: one removal takes the guard away', () => {
    const again = installDropGuard();
    remove();
    expect(dropOn(el('plain'), ['text/uri-list'])).toEqual({ over: false, drop: false });
    again();
    remove = installDropGuard();
    expect(dropOn(el('plain'), ['text/uri-list'])).toEqual({ over: true, drop: true });
  });
});
