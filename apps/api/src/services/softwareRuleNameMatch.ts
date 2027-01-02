/**
 * Matches a software policy rule name against an installed software name.
 *
 * Rule names are written by tenants and may contain any number of `*`
 * wildcards; installed names are reported by devices. The compliance worker
 * runs this for every (installed row, rule) pair on a thread that serves
 * every organisation, so the cost must be bounded by the input sizes. A
 * backtracking regex (`^a.*b.*c$`) is not: each extra `*` multiplies the
 * work on a long name. This is a table walk that costs at most
 * (rule length × name length) steps, with the same meaning the service has
 * always had:
 *   - `*` matches any run of characters, except line breaks;
 *   - every other character matches itself, compared case-insensitively;
 *   - the rule must match the whole name.
 * Case comparison and the line-break set follow JavaScript's `i` flag
 * without `u` (the regex this replaces), code unit by code unit, so existing
 * rules match exactly what they matched before.
 *
 * It must also stay as cheap as that regex on ordinary inputs: only the
 * live part of the table is visited, so a rule that stops matching early
 * costs as little as the regex's first literal mismatch, and a literal rule
 * costs one step per character.
 */

const STAR = 0x2a;

function isLineTerminator(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

/**
 * Case folding of one UTF-16 code unit, as a non-unicode `i` regex does it.
 * ASCII is computed inline; other code units are folded once and remembered
 * (0 means "not computed yet": no code unit at or above 128 folds to 0).
 */
const foldedAbove127 = new Uint16Array(0x10000);
function fold(code: number): number {
  if (code < 128) return code >= 0x61 && code <= 0x7a ? code - 0x20 : code;
  const known = foldedAbove127[code]!;
  if (known !== 0) return known;
  const upper = String.fromCharCode(code).toUpperCase();
  let folded = code;
  if (upper.length === 1) {
    const candidate = upper.charCodeAt(0);
    if (candidate >= 128) folded = candidate;
  }
  foldedAbove127[code] = folded;
  return folded;
}

/**
 * One text for all names that the matcher takes as equal, for a caller that
 * needs a key: two names have the same one exactly when a literal match of one
 * against the other is true. `toLowerCase` would also join names that the
 * matcher tells apart, such as those with the Kelvin sign and the letter K.
 */
export function foldRuleName(name: string): string {
  let folded = '';
  for (let i = 0; i < name.length; i += 1) folded += String.fromCharCode(fold(name.charCodeAt(i)));
  return folded;
}

// Two reusable rows of the table. The match is synchronous, so one pair per
// process is enough; they only grow.
let rowA = new Uint8Array(512);
let rowB = new Uint8Array(512);

/**
 * `options.literal`: the rule name was taken from inventory and is matched as
 * written, so `*` in it is an ordinary character (case-insensitive equality).
 */
export function matchesRuleName(
  ruleName: string,
  installedName: string,
  options?: { literal?: boolean },
): boolean {
  const m = ruleName.length;
  const n = installedName.length;

  // A rule without `*`, or a literal rule, is a plain case-insensitive equality check.
  if (options?.literal === true || ruleName.indexOf('*') === -1) {
    if (m !== n) return false;
    for (let i = 0; i < m; i += 1) {
      const r = ruleName.charCodeAt(i);
      const c = installedName.charCodeAt(i);
      if (r !== c && fold(r) !== fold(c)) return false;
    }
    return true;
  }

  if (rowA.length < n + 1) {
    rowA = new Uint8Array(n + 1);
    rowB = new Uint8Array(n + 1);
  }
  let row = rowA;
  let next = rowB;

  // row[j] = 1: the rule consumed so far matches the first j code units of
  // the name. Only cells in [lo, hi] are meaningful; cells outside are stale
  // and never read.
  row[0] = 1;
  let lo = 0;
  let hi = 0;

  for (let i = 0; i < m; i += 1) {
    const code = ruleName.charCodeAt(i);
    if (code === STAR) {
      // A run of `*` is one wildcard.
      while (i + 1 < m && ruleName.charCodeAt(i + 1) === STAR) i += 1;
      // next[j] = row[j] || (next[j-1] && name[j-1] is not a line break).
      let last = -1;
      let carry = 0;
      for (let j = lo; j <= n; j += 1) {
        let cell = j <= hi ? row[j]! : 0;
        if (!cell && carry && !isLineTerminator(installedName.charCodeAt(j - 1))) cell = 1;
        next[j] = cell;
        carry = cell;
        if (cell) last = j;
        else if (j > hi) break;
      }
      hi = last;
    } else {
      // next[j] = row[j-1] && name[j-1] equals this rule character.
      const target = fold(code);
      let first = -1;
      let last = -1;
      const end = Math.min(hi + 1, n);
      for (let j = lo + 1; j <= end; j += 1) {
        let cell = 0;
        if (row[j - 1]) {
          const c = installedName.charCodeAt(j - 1);
          if (c === code || fold(c) === target) cell = 1;
        }
        next[j] = cell;
        if (cell) {
          if (first === -1) first = j;
          last = j;
        }
      }
      if (first === -1) return false;
      lo = first;
      hi = last;
    }
    const swap = row;
    row = next;
    next = swap;
  }
  return hi === n && row[n] === 1;
}
