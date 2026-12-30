import { globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { NAMESPACES, englishTexts, englishTextsOf } from './englishTexts.mjs';

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file: string) => readFileSync(join(srcDir, file), 'utf8');
const sources = globSync('**/*.{ts,tsx}', { cwd: srcDir }).filter((file) => !/\.test\.|__tests__|__mocks__/.test(file));

/** The namespaces that a file's syntax tree names, and the choices it does not spell out. */
function namespacesInTree(source: string, file = 'x.tsx') {
  const used = new Set<string>();
  const unclear: string[] = [];
  const choice = (value: ts.Expression | undefined) => {
    if (!value) return;
    if (ts.isStringLiteralLike(value)) used.add(value.text);
    else if (ts.isArrayLiteralExpression(value)) value.elements.forEach(choice);
    else unclear.push(value.getText());
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && /(^|\.)(useTranslation|getFixedT|withTranslation)$/.test(node.expression.getText())) {
      choice(node.arguments[node.expression.getText().endsWith('getFixedT') ? 1 : 0]);
    }
    if (ts.isPropertyAssignment(node) && node.name.getText() === 'ns') choice(node.initializer);
    if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'ns') unclear.push('ns');
    if (ts.isJsxAttribute(node) && /^(ns|namespace)$/.test(node.name.getText()) && node.initializer) {
      choice(ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer as ts.StringLiteral);
    }
    // `t(cond ? 'devices:a' : 'devices:b')`, a table of keys, `devices:list.${x}`.
    const text = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) ? node.text : '';
    const [ns, key] = text.split(':', 2) as [string, string?];
    const goesOn = () => ts.isTemplateHead(node) || ts.isBinaryExpression(node.parent); // 'devices:' + key, and not startsWith('ai:')
    if (key !== undefined && NAMESPACES.includes(ns) && (key === '' ? goesOn() : JSON.stringify(englishTextsOf(`'${text}'`).some) !== '{}')) used.add(ns);
    // `${NS}:list.title`: the name is in a constant of this file, or it is a key we cannot read.
    if (ts.isTemplateExpression(node) && node.head.text === '' && /^:\w/.test(node.templateSpans[0]!.literal.text)) {
      const name = node.templateSpans[0]!.expression.getText();
      const value = new RegExp(`\\bconst ${name.replace(/\W/g, '\\$&')}\\b[^=\\n]*= *['"\`](\\w+)['"\`]`).exec(source)?.[1];
      if (value && NAMESPACES.includes(value)) used.add(value);
      else if (ts.isCallExpression(node.parent) && /(^|\.)(t|exists)$/.test(node.parent.expression.getText())) unclear.push(node.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  return { used, unclear };
}

describe('the English texts a module brings', () => {
  it('are found for every namespace the source names', () => {
    const missed = sources.flatMap((file) => {
      const source = read(file);
      const { whole, some } = englishTextsOf(source);
      const found = new Set(['common', 'pages', ...whole, ...Object.keys(some)]);
      const { used, unclear } = namespacesInTree(source, file);
      return [...[...used].filter((ns) => !found.has(ns)), ...unclear.map((code) => `not a literal: ${code}`)].map((what) => `${file}: ${what}`);
    });
    expect(missed.filter((entry) => !NAMED_ELSEWHERE.includes(entry))).toEqual([]);
  }, 60_000);

  // An island gets these as props, and no module of the page names them.
  it('are the ones every page has, for keys in .astro files', () => {
    const keys = globSync('**/*.astro', { cwd: srcDir }).flatMap((file) => {
      const { whole, some } = englishTextsOf(read(file));
      return [...whole, ...Object.keys(some)].filter((ns) => ns !== 'common' && ns !== 'pages').map((ns) => `${file}: ${ns}`);
    });
    expect(keys).toEqual([]);
  });

  it('are the whole namespace for a hook, and only the matching keys for a prefixed key', () => {
    expect(englishTextsOf("useTranslation(['common', 'devices']); t('x', { ns: 'alerts' })").whole).toEqual(['common', 'devices', 'alerts']);
    expect(englishTextsOf('t(`errors:${code}`)').whole).toEqual(['errors']);
    const { whole, some } = englishTextsOf("t('settings:stepUpPrompt.ssoVerified'); can('devices:read')");
    expect(whole).toEqual([]);
    expect(some).toEqual({ settings: { stepUpPrompt: { ssoVerified: expect.any(String) } } });
  });

  it('come with the module, and are all there on the server', async () => {
    const { i18n } = await import('./index');
    expect(i18n.exists('common:actions.save')).toBe(true);
    expect(i18n.hasResourceBundle('en', 'settings')).toBe(false);
    await import('../../components/settings/StepUpPrompt');
    expect(i18n.exists('settings:stepUpPrompt.ssoVerified')).toBe(true);
    expect(i18n.exists('settings:profilePage')).toBe(false);

    const onServer = englishTexts().transform('', join(srcDir, 'lib/i18n/index.ts'), { ssr: true });
    for (const ns of NAMESPACES) expect(onServer?.code).toContain(`virtual:english/${ns}'`);
  });

  it('are merged when a namespace arrives in parts, in any order', async () => {
    const { i18n } = await import('./index');
    const { addEnglish } = await import('./english');
    addEnglish('probe', { a: { one: '1' } });
    addEnglish('probe', { a: { one: '1', two: '2' }, b: '3' });
    addEnglish('probe', { a: { one: '1' } });
    expect(i18n.getResourceBundle('en', 'probe')).toEqual({ a: { one: '1', two: '2' }, b: '3' });
  });
});

const NAMED_ELSEWHERE = [
  // The caller passes the namespace as a literal, which brings its texts.
  'components/shared/SortableTh.tsx: not a literal: ns',
  // Reads the namespace of a locale file from its name.
  'lib/i18n/index.ts: not a literal: match[2]',
  'lib/i18n/index.ts: not a literal: ns',
];
