import { globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { NAMESPACES, englishTexts, englishTextsOf } from './englishTexts.mjs';

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file: string) => readFileSync(join(srcDir, file), 'utf8');
const sources = globSync('**/*.{ts,tsx}', { cwd: srcDir }).filter((file) => !/\.test\.|__tests__|__mocks__/.test(file));

/** The texts a file names in its syntax tree that the plugin does not bring, and the names it does not spell out. */
function missedTexts(source: string, file = 'x.tsx'): string[] {
  const { whole, some } = englishTextsOf(source);
  const used = new Set<string>(); // whole namespaces
  const keys: string[] = [];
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
    if (key !== undefined && NAMESPACES.includes(ns)) {
      if (key !== '') keys.push(`'${text}'`);
      else if (ts.isTemplateHead(node) || ts.isBinaryExpression(node.parent)) used.add(ns); // 'devices:' + key, and not startsWith('ai:')
      // const PREFIX = 'devices:', and then t(PREFIX + key) or t(`${PREFIX}list.title`)
      else if (ts.isVariableDeclaration(node.parent) && new RegExp(`\\b(t|exists)\\((?:\\s|/\\*.*?\\*/)*(\`\\$\\{)?${node.parent.name.getText()}\\b`).test(source)) unclear.push(node.parent.getText());
    }
    // `${NS}:list.title`: the name is in a constant of this file, or it is a key we cannot read.
    if (ts.isTemplateExpression(node) && node.head.text === '' && /^:(\w|$)/.test(node.templateSpans[0]!.literal.text)) {
      const name = node.templateSpans[0]!.expression.getText();
      const value = new RegExp(`\\bconst ${name.replace(/\W/g, '\\$&')}\\b[^=\\n]*= *['"\`](\\w+)['"\`]`).exec(source)?.[1];
      const isKey = /^:\w+\.\w/.test(node.templateSpans[0]!.literal.text) || (ts.isCallExpression(node.parent) && /(^|\.)(t|exists)$/.test(node.parent.expression.getText()));
      if (value && NAMESPACES.includes(value)) used.add(value);
      else if (isKey) unclear.push(node.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  // Nothing is added when the plugin already saw every key.
  const all = keys.length > 0 ? englishTextsOf([source, ...keys].join('\n')).some : some;
  return [
    ...[...used].filter((ns) => !['common', 'pages', ...whole].includes(ns)),
    ...Object.keys(all).filter((ns) => JSON.stringify(all[ns]) !== JSON.stringify(some[ns])).map((ns) => `keys of ${ns}`),
    ...unclear.map((code) => `not a literal: ${code}`),
  ];
}

describe('the English texts a module brings', () => {
  it('are found for every namespace the source names', () => {
    const missed = sources.flatMap((file) => missedTexts(read(file), file).map((what) => `${file}: ${what}`));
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
    expect(englishTextsOf("i18n.getFixedT(getLang(), 'settings')('profilePage.title')").whole).toEqual(['settings']);
    expect(englishTextsOf('t(`errors:${code}`)').whole).toEqual(['errors']);
    const { whole, some } = englishTextsOf("t('settings:stepUpPrompt.ssoVerified'); can('devices:read')");
    expect(whole).toEqual([]);
    expect(some).toEqual({ settings: { stepUpPrompt: { ssoVerified: expect.any(String) } } });
  });

  it('are reported when the plugin brings only a part, or cannot read the name', () => {
    const part = "t('settings:stepUpPrompt.ssoVerified');";
    expect(missedTexts(part)).toEqual([]);
    expect(missedTexts(`${part} i18n.getFixedT(getLang(), 'settings')('profilePage.title')`)).toEqual([]);
    expect(missedTexts(`${part} const NS = 'settings'; t(\`\${NS}:profilePage.title\`)`)).toEqual(['settings']);
    expect(missedTexts("const P = 'devices:'; t(/* i18n-dynamic */ P + key)")).toEqual(["not a literal: P = 'devices:'"]);
    expect(missedTexts('t(`${scope}:${key}`)')).toEqual(['not a literal: `${scope}:${key}`']);
    expect(missedTexts('const k = `${NS}:a.b`')).toEqual(['not a literal: `${NS}:a.b`']);
    expect(missedTexts("const P = 'monitoring:'; id.startsWith(P); can('ai:read'); fetch(`${host}:${port}`)")).toEqual([]);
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
