/**
 * Guard (#14038): no direct `Element.scrollIntoView` in apps/web/src.
 *
 * scrollIntoView scrolls every scrollable ancestor, `overflow: hidden` ones
 * included: the app frame in DashboardLayout, a rounded card that hides its
 * overflow, a collapsed nav section. When the target sits further down than
 * its own scroll area can move, one of those shifts with no scrollbar to put
 * it back (the top bar went out of view in #14036 and #14038).
 * `scrollWithinNearest` (lib/scrollWithin.ts) scrolls only the nearest
 * ancestor that may scroll, with `block: 'center' | 'start'` and smooth
 * behaviour.
 *
 * Allowlist: baselines/no-direct-scroll-into-view.txt, one
 * `path | reason` per line, sorted. Keep it short: only `block: 'nearest'`
 * calls that move a list or tab strip by the least amount (a nearest scroll
 * of something already inside its scroller moves no ancestor).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSourceFiles, readBaseline, stripComments, WEB_SRC } from './uiCoherenceGuard';

/** True when the comment-stripped source calls scrollIntoView (plain or optional call). */
export function callsScrollIntoView(strippedSource: string): boolean {
  return /\.scrollIntoView\s*(?:\?\.)?\s*\(/.test(strippedSource);
}

function scan(): string[] {
  return listSourceFiles().filter((rel) => callsScrollIntoView(stripComments(readFileSync(join(WEB_SRC, rel), 'utf8'))));
}

function parseAllowlist(): { path: string; reason: string }[] {
  return readBaseline('no-direct-scroll-into-view').map((line) => {
    const m = /^(\S+)\s+\|\s+(.+)$/.exec(line);
    if (!m) throw new Error(`baselines/no-direct-scroll-into-view.txt: bad line "${line}". Format: path | <reason>`);
    return { path: m[1], reason: m[2] };
  });
}

describe('no-direct-scroll-into-view (#14038)', () => {
  const entries = parseAllowlist();
  const allowed = entries.map((e) => e.path);

  it('has no direct scrollIntoView outside the allowlist', () => {
    const fresh = scan().filter((f) => !allowed.includes(f));
    expect(
      fresh,
      'Direct scrollIntoView can shift the app frame or an overflow-hidden ancestor (#14038). ' +
        'Use scrollWithinNearest(el, { block, behavior }) from apps/web/src/lib/scrollWithin.ts.',
    ).toEqual([]);
  }, 30_000);

  it('has no stale allowlist entry', () => {
    const found = new Set(scan());
    expect(
      allowed.filter((p) => !found.has(p)),
      'These files no longer call scrollIntoView. Delete them from apps/web/src/lib/__tests__/baselines/no-direct-scroll-into-view.txt.',
    ).toEqual([]);
  }, 30_000);

  it('is sorted, short, has no duplicate and gives every entry a reason', () => {
    expect(allowed).toEqual([...allowed].sort());
    expect(new Set(allowed).size).toBe(allowed.length);
    expect(entries.length).toBeLessThanOrEqual(8);
  });

  it('matcher is not vacuous (fixtures)', () => {
    expect(callsScrollIntoView(stripComments('el.scrollIntoView({ block: "center" });'))).toBe(true);
    expect(callsScrollIntoView(stripComments('ref.current?.scrollIntoView?.({ block: "start" });'))).toBe(true);
    expect(callsScrollIntoView(stripComments('el.scrollIntoView ();'))).toBe(true);
    expect(callsScrollIntoView(stripComments('// el.scrollIntoView({ block: "center" });'))).toBe(false);
    expect(callsScrollIntoView(stripComments("if (typeof el.scrollIntoView === 'function') {}"))).toBe(false);
    expect(callsScrollIntoView(stripComments('scrollWithinNearest(el, { block: "center" });'))).toBe(false);
  });
});
