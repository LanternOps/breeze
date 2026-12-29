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

const FEATURE_TEST = /typeof\s+[\w$.?[\]]+\.scrollIntoView\b/g;
const NEAREST_CALL = /\.scrollIntoView\s*(?:\?\.)?\s*\(\s*\{\s*block:\s*(['"])nearest\1\s*(?:,\s*inline:\s*(['"])nearest\2\s*)?,?\s*\}\s*\)/g;

/** True when the comment-stripped source names scrollIntoView at all (a call, `.call`, `['scrollIntoView']`, destructuring). */
export function usesScrollIntoView(strippedSource: string): boolean {
  return /\bscrollIntoView(?:IfNeeded)?\b/.test(strippedSource);
}

/** True when a use is left over once feature tests and literal `block: 'nearest'` calls are taken out. */
export function usesMoreThanNearest(strippedSource: string): boolean {
  return usesScrollIntoView(strippedSource.replace(FEATURE_TEST, '').replace(NEAREST_CALL, ''));
}

const strippedSourceOf = (rel: string) => stripComments(readFileSync(join(WEB_SRC, rel), 'utf8'));

function scan(): string[] {
  return listSourceFiles().filter((rel) => usesScrollIntoView(strippedSourceOf(rel)));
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

  it('lets an allowlisted file make only block-nearest calls', () => {
    expect(
      allowed.filter((p) => usesMoreThanNearest(strippedSourceOf(p))),
      "The allowlist covers scrollIntoView({ block: 'nearest' }) only. Use scrollWithinNearest for center and start.",
    ).toEqual([]);
  });

  it('is sorted, short, has no duplicate and gives every entry a reason', () => {
    expect(allowed).toEqual([...allowed].sort());
    expect(new Set(allowed).size).toBe(allowed.length);
    expect(entries.length).toBeLessThanOrEqual(8);
  });

  it('matchers are not vacuous (fixtures)', () => {
    const uses = (src: string) => usesScrollIntoView(stripComments(src));
    expect(uses('el.scrollIntoView({ block: "center" });')).toBe(true);
    expect(uses('ref.current?.scrollIntoView?.({ block: "start" });')).toBe(true);
    expect(uses('Element.prototype.scrollIntoView.call(el);')).toBe(true);
    expect(uses("el['scrollIntoView']();")).toBe(true);
    expect(uses('const { scrollIntoView } = el;')).toBe(true);
    expect(uses('// el.scrollIntoView({ block: "center" });')).toBe(false);
    expect(uses('scrollWithinNearest(el, { block: "center" });')).toBe(false);

    const nearest = "if (typeof el?.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });";
    expect(usesMoreThanNearest(nearest)).toBe(false);
    expect(usesMoreThanNearest("t?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });")).toBe(false);
    expect(usesMoreThanNearest(`${nearest} el.scrollIntoView({ block: 'center' });`)).toBe(true);
    expect(usesMoreThanNearest(`${nearest} el.scrollIntoView();`)).toBe(true);
  });
});
