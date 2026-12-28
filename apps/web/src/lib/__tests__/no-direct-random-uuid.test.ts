/**
 * Guard (#12802): no direct `crypto.randomUUID` in apps/web/src.
 *
 * `crypto.randomUUID` exists only in a secure context. On a plain-HTTP origin
 * that is not localhost (e.g. a self-hosted server reached by LAN address) it is
 * undefined, so every direct call throws `TypeError: crypto.randomUUID is not a
 * function` and the action that needed the id silently does nothing. Use
 * `randomUuid()` from `lib/randomUuid.ts`, which falls back to
 * `crypto.getRandomValues` (available in every context).
 *
 * AST check (TypeScript compiler API) on non-test .ts/.tsx files: flags any
 * property access or element access named `randomUUID` (`crypto.randomUUID`,
 * `window.crypto.randomUUID`, `crypto['randomUUID']`) and any destructuring of
 * `randomUUID` out of an object. Comments and strings are ignored. The only
 * allowed reference is the helper itself. Test files run under Node/jsdom, where
 * `randomUUID` always exists, so they are out of scope.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = resolve(__dirname, '../..'); // apps/web/src

const ALLOWED = new Set(['lib/randomUuid.ts']);

function isTestFile(rel: string): boolean {
  return /\.test\.tsx?$/.test(rel) || rel.split('/').includes('__tests__') || rel.split('/').includes('__mocks__');
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules') continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(entry) && !entry.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

export function findDirectRandomUuid(source: string, fileName = 'file.tsx'): number[] {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const lines: number[] = [];
  const hit = (node: ts.Node) => lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'randomUUID') hit(node);
    else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === 'randomUUID'
    ) hit(node);
    else if (ts.isBindingElement(node)) {
      const key = node.propertyName ?? node.name;
      if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === 'randomUUID') hit(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return lines;
}

describe('no direct crypto.randomUUID in apps/web/src (#12802)', () => {
  it('detector catches the forms it claims to and ignores comments/strings (control)', () => {
    expect(findDirectRandomUuid('const a = crypto.randomUUID();')).toEqual([1]);
    expect(findDirectRandomUuid('const a = window.crypto.randomUUID();')).toEqual([1]);
    expect(findDirectRandomUuid("const a = crypto['randomUUID']();")).toEqual([1]);
    expect(findDirectRandomUuid('const { randomUUID } = crypto;')).toEqual([1]);
    expect(findDirectRandomUuid('const { randomUUID: r } = globalThis.crypto;')).toEqual([1]);
    expect(findDirectRandomUuid('// crypto.randomUUID() is secure-context only\nconst s = "crypto.randomUUID";')).toEqual([]);
    expect(findDirectRandomUuid('const a = randomUuid();')).toEqual([]);
  });

  it('every id in non-test web source goes through lib/randomUuid', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC_ROOT)) {
      const rel = relative(SRC_ROOT, file).split(sep).join('/');
      if (ALLOWED.has(rel) || isTestFile(rel)) continue;
      const text = readFileSync(file, 'utf8');
      // Every form the detector flags spells `randomUUID` literally, so files
      // without it cannot offend; skipping their parse keeps the walk cheap.
      if (!text.includes('randomUUID')) continue;
      for (const line of findDirectRandomUuid(text, file)) offenders.push(`${rel}:${line}`);
    }
    expect(
      offenders,
      'crypto.randomUUID is undefined on a non-secure origin (plain HTTP, not localhost). ' +
        "Import { randomUuid } from '@/lib/randomUuid' instead.",
    ).toEqual([]);
  }, 60_000);
});
