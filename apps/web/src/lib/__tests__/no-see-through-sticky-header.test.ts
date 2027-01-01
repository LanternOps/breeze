/**
 * Guard: a table header that stays in place while its rows scroll must be
 * opaque, or the rows are read through it (#13119). `bg-muted/40` alone is
 * see-through. Use `STICKY_TABLE_HEAD` from components/shared/stickyTableHead.ts.
 *
 * There is no baseline on purpose: no file is allowed to do this.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSourceFiles, stripComments, WEB_SRC } from './uiCoherenceGuard';

const STRING = /"[^"\n]*"|'[^'\n]*'|`[^`]*`/g;
/** The utility without its variants: `max-sm:hover:bg-card` -> `bg-card`. */
const bare = (token: string) => token.slice(token.lastIndexOf(':') + 1);
const SEE_THROUGH = /^bg-(?!linear|gradient|clip|origin|blend).+\/(?:\d+|\[.+\])$|^bg-transparent$/;
const OPAQUE = /^bg-(?:card|background|muted|popover|secondary|white|black|[a-z]+-\d{2,3})$/;

/** Class strings of sticky headers that the rows behind them show through. */
export function seeThroughStickyHeaders(source: string): string[] {
  const src = stripComments(source);
  const found: string[] = [];
  const check = (classes: string, isHead: boolean) => {
    const tokens = classes.split(/[\s"'`]+/);
    const sticky = tokens.find((t) => bare(t) === 'sticky');
    if (sticky === undefined || !tokens.some((t) => /^-?top-/.test(bare(t)))) return;
    // An opaque colour counts always, or under the variant that makes it sticky; `hover:bg-card` does not.
    const when = sticky.slice(0, -'sticky'.length);
    const opaque = tokens.some((t) => OPAQUE.test(t) || (t.startsWith(when) && OPAQUE.test(t.slice(when.length))));
    // And a see-through one counts under any variant: `bg-card dark:bg-muted/40` is see-through at night.
    if (tokens.some((t) => SEE_THROUGH.test(bare(t))) || (isHead && !opaque)) found.push(classes);
  };
  // A head written in place, whichever way its class is spelled: no background is see-through too.
  for (const [tag] of src.matchAll(/<(?:thead|th)\b[^>]*>/g)) {
    // A shared constant is checked where it is defined, by the loop below.
    if (!/className=\{[A-Z_]+\}/.test(tag)) check((tag.match(STRING) ?? []).join(' '), true);
  }
  for (const [text] of src.replace(/<(?:thead|th)\b[^>]*>/g, '').matchAll(STRING)) check(text.slice(1, -1), false);
  return found;
}

describe('no-see-through-sticky-header', () => {
  it('no sticky header in the console lets the rows behind it show through', () => {
    const offenders = listSourceFiles().flatMap((rel) =>
      seeThroughStickyHeaders(readFileSync(join(WEB_SRC, rel), 'utf8')).map((classes) => `${rel}: ${classes}`));
    expect(offenders).toEqual([]);
  }, 30_000);

  it.each([
    '<thead className="bg-muted/40 sticky top-0">',
    '<thead className="sticky top-0 bg-muted/[0.4]">',
    '<thead className={cn("sticky top-0", "bg-muted/30")}>',
    '<thead className="sticky top-0">',
    '<thead className="sticky top-0 hover:bg-muted">',
    '<thead className="sticky top-0 bg-muted/40 dark:bg-card">',
    '<thead className="sticky top-0 bg-card dark:bg-muted/40">',
    "const HEAD = 'sticky top-0 bg-muted/40';",
    '<div className="sm:sticky sm:top-0 bg-background/95">',
  ])('refuses %s', (source) => expect(seeThroughStickyHeaders(source)).toHaveLength(1));

  it.each([
    '<thead className="sticky top-0 bg-muted">',
    '<thead className="sticky top-0 bg-card bg-linear-to-r from-muted/40 to-muted/40">',
    '<thead className={STICKY_TABLE_HEAD}>',
    '<thead className="sm:sticky sm:top-0 sm:bg-card">',
    '<thead className="bg-muted/40">',
    '<td className="sticky right-0 bg-card">',
    '<nav className="lg:sticky lg:top-6">',
    '<div className="sticky top-0 bg-background"><div className="bg-muted/40">',
  ])('accepts %s', (source) => expect(seeThroughStickyHeaders(source)).toEqual([]));
});
