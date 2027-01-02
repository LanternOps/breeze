import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

// A placeholder is gone once something is typed, so it is no name.
const src = join(dirname(fileURLToPath(import.meta.url)), '..');

function inputsOf(path: string): { at: string; named: boolean }[] {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: { at: string; named: boolean }[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && node.tagName.getText() === 'TextInput') {
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      found.push({
        at: `${relative(src, path)}:${line}`,
        named: node.attributes.properties.some(
          (p) => ts.isJsxAttribute(p) && p.name.getText() === 'accessibilityLabel' && p.initializer !== undefined,
        ),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

it('every input field of the app has a spoken name', () => {
  const inputs = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.tsx'))
    .flatMap((file) => inputsOf(join(src, file)));
  expect(inputs.length).toBeGreaterThan(15);
  expect(inputs.filter((input) => !input.named).map((input) => input.at)).toEqual([]);
});
