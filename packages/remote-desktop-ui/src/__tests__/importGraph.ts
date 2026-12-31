import { dirname, join, relative, sep } from 'node:path';
import ts from 'typescript';

export interface ImportGraphOptions {
  /** Every file under this folder is package code; anything else is outside. */
  srcDir: string;
  /** Files to start from. */
  roots: string[];
  /** The text of a file, or null when there is none at that path. */
  read(path: string): string | null;
  /** Whether `importer` may import this npm package (or Node builtin). */
  allows(packageName: string, importer: string): boolean;
}

const SUFFIXES = ['', '.ts', '.tsx', `${sep}index.ts`, `${sep}index.tsx`];

/** Every module a file names: imports, re-exports, import types, import() and require(). Null for one no string names. */
function specifiersOf(path: string, text: string): Array<string | null> {
  const found: Array<string | null> = [];
  const add = (node: ts.Node | undefined) =>
    found.push(node && ts.isStringLiteralLike(node) ? node.text : null);
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier) add(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) add(node.expression);
    else if (ts.isImportTypeNode(node)) add(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined);
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) add(node.arguments[0]);
    // import.meta.glob takes patterns, so what it reaches is not named either.
    else if (ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression) && node.name.text.startsWith('glob')) add(undefined);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false));
  return found;
}

const packageName = (specifier: string) =>
  specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');

/**
 * Follows the imports of `roots`, by path and never by name, so a re-export
 * under another name hides nothing. Returns one line per import the package may
 * not have: a file outside `srcDir`, a package `allows` refuses, or a target
 * that cannot be determined. Files outside are followed too, so the line that
 * says why they are a problem is there as well.
 */
export function importProblems({ srcDir, roots, read, allows }: ImportGraphOptions): string[] {
  const problems: string[] = [];
  const seen = new Set<string>(roots);
  const queue = roots.map((path) => ({ path, chain: relative(srcDir, path) }));
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { path, chain } = next;
    const text = read(path);
    if (text === null || !/\.[cm]?[jt]sx?$/.test(path)) continue;
    for (const specifier of specifiersOf(path, text)) {
      if (specifier === null) {
        problems.push(`${chain} -> a computed import`);
        continue;
      }
      const step = `${chain} -> ${specifier}`;
      if (!specifier.startsWith('.')) {
        if (!allows(packageName(specifier), path)) problems.push(step);
        continue;
      }
      const base = join(dirname(path), specifier.replace(/\?.*$/, ''));
      const target = SUFFIXES.map((suffix) => base + suffix).find((candidate) => read(candidate) !== null);
      if (!target) {
        problems.push(`${step} (not found)`);
        continue;
      }
      if (!target.startsWith(srcDir)) problems.push(`${step} (outside the package)`);
      if (seen.has(target)) continue;
      seen.add(target);
      queue.push({ path: target, chain: step });
    }
  }
  return problems;
}
