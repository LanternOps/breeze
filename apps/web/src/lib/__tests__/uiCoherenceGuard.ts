/**
 * Shared scan + baseline compare for the UI coherence guard tests
 * (docs/agents/ui-coherence.md section 7, decision D6).
 *
 * A guard names a rule, a pattern and the shared part to use instead. It scans
 * the non-test source of apps/web/src and compares the offending files with a
 * baseline (`baselines/<name>.txt`, one path per line, sorted, relative to
 * apps/web/src). It fails on (a) an offending file that is not in the baseline
 * and (b) a baseline entry that no longer offends, so the baseline only shrinks.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const WEB_SRC = resolve(HERE, '../..');

export function isTestPath(rel: string): boolean {
  const parts = rel.split('/');
  return (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel) ||
    parts.includes('__tests__') ||
    parts.includes('__mocks__') ||
    parts.includes('test-utils')
  );
}

/** Non-test source files under apps/web/src, as sorted forward-slash relative paths. */
export function listSourceFiles(exts: readonly string[] = ['.ts', '.tsx', '.astro']): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (exts.some((e) => entry.endsWith(e)) && !entry.endsWith('.d.ts')) {
        const rel = relative(WEB_SRC, full).split(sep).join('/');
        if (!isTestPath(rel)) out.push(rel);
      }
    }
  };
  walk(WEB_SRC);
  return out.sort();
}

/**
 * Blanks block, line and HTML comments (newlines kept) so a rule named in a
 * comment is not a hit. A small scanner, not regexes, so `/*` inside a `//`
 * comment or `//` inside a string does not hide real code. Single and double
 * quoted strings end at a newline, so an apostrophe in JSX text cannot swallow
 * the rest of the file.
 */
export function stripComments(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else if (c === '<' && src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      const stop = end === -1 ? n : end + 3;
      out += src.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && src[j] !== c && !(c !== '`' && src[j] === '\n')) j += src[j] === '\\' ? 2 : 1;
      const stop = Math.min(j + 1, n);
      out += src.slice(i, stop);
      i = stop;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Whether the comment-stripped source draws rows by hand: a table, or a card for each entry. */
export function drawsRows(src: string): boolean {
  return /<table\b|<tbody\b/.test(src) || /\.map\s*\([\s\S]{0,2000}?<DataCard\b/.test(src);
}

/** The names a source imports in braces, without `type` and by their own name. */
export function importedNames(src: string): string[] {
  const names: string[] = [];
  for (const m of src.matchAll(/\bimport\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from/g)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim();
      if (name) names.push(name);
    }
  }
  return names;
}

export function readBaseline(name: string): string[] {
  const raw = readFileSync(join(HERE, 'baselines', `${name}.txt`), 'utf8');
  return raw.split('\n').map((l) => l.trim()).filter(Boolean);
}

export interface GuardSpec {
  /** Baseline file name, without extension. */
  name: string;
  /** Short rule label, e.g. "rule 14". */
  rule: string;
  /** What the offending files do. */
  problem: string;
  /** What to use instead. */
  useInstead: string;
  /** True when the (comment-stripped) source offends. */
  offends: (source: string, rel: string) => boolean;
  /** Files the rule does not apply to. */
  exempt?: (rel: string) => boolean;
}

export function findOffenders(spec: Pick<GuardSpec, 'offends' | 'exempt'>): string[] {
  return listSourceFiles()
    .filter((rel) => !spec.exempt?.(rel))
    .filter((rel) => spec.offends(stripComments(readFileSync(join(WEB_SRC, rel), 'utf8')), rel));
}

/** Returns failure messages; empty means the guard holds. */
export function compareToBaseline(spec: GuardSpec, offenders: string[], baseline: string[]): string[] {
  const base = new Set(baseline);
  const found = new Set(offenders);
  const fresh = offenders.filter((f) => !base.has(f));
  const stale = baseline.filter((f) => !found.has(f));
  const problems: string[] = [];
  if (fresh.length) {
    problems.push(
      `New ${spec.problem} (UI coherence ${spec.rule}). Use ${spec.useInstead}. ` +
        `See docs/agents/ui-coherence.md. Do not add to the baseline.\n  ${fresh.join('\n  ')}`,
    );
  }
  if (stale.length) {
    problems.push(
      `These files no longer offend (${spec.rule}). Delete them from ` +
        `apps/web/src/lib/__tests__/baselines/${spec.name}.txt so the baseline only shrinks:\n  ${stale.join('\n  ')}`,
    );
  }
  return problems;
}

export function checkGuard(spec: GuardSpec): string[] {
  const baseline = readBaseline(spec.name);
  const problems: string[] = [];
  const sorted = [...baseline].sort();
  if (baseline.some((l, i) => l !== sorted[i]) || new Set(baseline).size !== baseline.length) {
    problems.push(`baselines/${spec.name}.txt must be sorted with no duplicates.`);
  }
  return [...problems, ...compareToBaseline(spec, findOffenders(spec), baseline)];
}
