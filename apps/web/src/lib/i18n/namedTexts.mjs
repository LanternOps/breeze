// Which texts does a file name? Read from its source, so nobody has to keep a list.
//
// A text has an address: `tickets:list.empty` is the key `list.empty` of the catalogue `tickets`. An address can
// also be a group (`tickets:list`) or the beginning of a name (`tickets:list.rows_*`, `tickets:chip.*`), for a key that
// is put together while the page runs. `errors:*` are the texts of a catalogue that stand in no group: where only the
// catalogue is known, the key is a code of the server, or it has a dot and is written out in the file it comes from.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../..');
const LOCALES = join(SRC, 'locales');

/** @typedef {Record<string, Record<string, unknown>>} Catalogues */

/** @returns {Catalogues} */
export function catalogues(locale = 'en') {
  return Object.fromEntries(readdirSync(join(LOCALES, locale)).filter((name) => name.endsWith('.json')).sort()
    .map((name) => [name.slice(0, -5), JSON.parse(readFileSync(join(LOCALES, locale, name), 'utf8'))]));
}

/**
 * The texts behind addresses. An address that the catalogue does not have brings nothing.
 * @param {string[]} addresses @param {Catalogues} all @returns {Catalogues}
 */
export function pickTexts(addresses, all) {
  /** @type {Catalogues} */ const picked = {};
  for (const address of addresses) {
    const colon = address.indexOf(':');
    const namespace = address.slice(0, colon);
    const path = address.slice(colon + 1).split('.');
    const name = /** @type {string} */ (path.pop());
    /** @type {any} */ let from = all[namespace];
    /** @type {any} */ let to = (picked[namespace] ??= {});
    for (const part of path) {
      from = from?.[part];
      to = (to[part] ??= {});
    }
    const loose = path.length === 0 && name === '*';
    for (const key of Object.keys(from ?? {})) if (fits(key, name) && !(loose && isGroup(from[key]))) to[key] = isGroup(from[key]) ? structuredClone(from[key]) : from[key];
  }
  return picked;
}

/** @param {unknown} value */
const isGroup = (value) => typeof value === 'object' && value !== null;
/**
 * A plural form or a context (`rows_one`, `reason_denied`) belongs to its name.
 * @param {string} key @param {string} name the last part of an address
 */
const fits = (key, name) => name.endsWith('*') ? key.startsWith(name.slice(0, -1)) : key === name || key.startsWith(`${name}_`);

/** @param {ts.Node | undefined} node @returns {string[]} */
const literals = (node) => !node ? [] : ts.isStringLiteralLike(node) ? [node.text] : ts.isArrayLiteralExpression(node) ? node.elements.flatMap(literals) : [];
/** @param {ts.Expression} callee */
const calleeName = (callee) => ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
/** @param {string} source @param {string} file */
const parse = (source, file) => ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/**
 * @param {string} source
 * @param {string} file
 * @param {Catalogues} all
 * @returns {string[]} sorted addresses
 */
export function namedTexts(source, file, all) {
  const tree = parse(source, file);
  /** @type {Set<string>} */ const named = new Set();
  /** The catalogues that the file opens: a key without a colon is looked for there first. @type {Set<string>} */
  const opened = new Set();
  /** `start`: only the beginning is known. `alone`: a single word that stands where a key stands. @type {{ text: string, start: boolean, alone: boolean }[]} */
  const words = [];
  const constants = textConstants(tree);
  /** `${group}.${name}`: the group is one of the single words of this file. */
  let groupFromList = false;

  /** A whole key comes from a variable: it can be a single word that stands in another file. */
  let keyFromVariable = false;

  /** The words that a part of a template can be: a constant, or a choice between two. @param {ts.Expression} node @returns {string[]} */
  const values = (node) => {
    if (ts.isConditionalExpression(node) && ts.isStringLiteralLike(node.whenTrue) && ts.isStringLiteralLike(node.whenFalse)) return [node.whenTrue.text, node.whenFalse.text];
    const constant = ts.isIdentifier(node) ? constants.get(node.text)?.text : undefined;
    return constant === undefined ? [] : [constant];
  };
  /** What a template can begin with, as far as it is known. @param {ts.TemplateExpression} node */
  const beginnings = (node) => {
    let texts = [node.head.text];
    for (const span of node.templateSpans) {
      const possible = values(span.expression);
      if (possible.length === 0) return texts.map((text) => ({ text, start: true }));
      texts = texts.flatMap((text) => possible.map((value) => text + value + span.literal.text));
    }
    return texts.map((text) => ({ text, start: false }));
  };

  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name === 'useTranslation') {
        const asked = literals(node.arguments[0]);
        for (const ns of asked.length > 0 ? asked : ['common']) if (all[ns]) opened.add(ns);
      } else if (name === 't' || name === 'exists') opened.add('common');
      const key = node.arguments[0];
      if (name === 't' && key && (ts.isIdentifier(key) || ts.isPropertyAccessExpression(key) || ts.isElementAccessExpression(key))) keyFromVariable = true;
      if (name === 'getFixedT') for (const ns of literals(node.arguments[1])) if (all[ns]) opened.add(ns);
    }
    if (ts.isPropertyAssignment(node) && node.name.getText(tree) === 'ns') for (const ns of literals(node.initializer)) if (all[ns]) opened.add(ns);
    if (ts.isJsxAttribute(node) && node.name.getText(tree) === 'ns' && node.initializer) for (const ns of literals(node.initializer)) if (all[ns]) opened.add(ns);
    if (ts.isStringLiteralLike(node)) {
      const around = ts.isAsExpression(node.parent) ? node.parent.parent : node.parent;
      const constant = ts.isVariableDeclaration(around) && ts.isIdentifier(around.name) ? constants.get(around.name.text) : undefined;
      // A constant that only begins the templates of this file is read there, with what follows it.
      if (constant?.node === node && !constant.leaves) return;
      const alone = ts.isVariableDeclaration(around) || (ts.isCallExpression(around) && around.arguments[0] === node && ['t', 'exists'].includes(calleeName(around.expression)));
      words.push({ text: node.text, start: node.text.endsWith('.'), alone });
    } else if (ts.isTemplateExpression(node)) {
      const known = beginnings(node);
      if (known[0].text === '' && node.templateSpans[0].literal.text.startsWith('.') && ts.isCallExpression(node.parent) && ['t', 'exists'].includes(calleeName(node.parent.expression))) groupFromList = true;
      words.push(...known.map((one) => ({ ...one, alone: false })));
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  for (const { text } of words) if (text.endsWith(':') && all[text.slice(0, -1)]) opened.add(text.slice(0, -1));

  if (keyFromVariable) for (const ns of opened) if (Object.values(all[ns] ?? {}).some((one) => !isGroup(one))) named.add(`${ns}:*`);

  for (const { text, start, alone } of words) {
    const match = /^(?:([A-Za-z]\w*):)?([\w.-]*(?:\.[\w-]+:[\w-]+)?)$/.exec(text);
    if (!match) continue;
    const [, before, key] = match;
    if (before !== undefined) {
      if (all[before] && (key !== '' || start) && isThere(all[before], key, start)) named.add(`${before}:${key}${start ? '*' : ''}`);
      continue;
    }
    const dotted = key.includes('.');
    if (key === '' || (start && !dotted)) continue;
    /** @param {Iterable<string>} namespaces */
    const look = (namespaces) => [...namespaces].filter((ns) => isThere(all[ns], key, start)
      // A single word is a key only where the file reads texts, and the name of a group only where it stands by itself.
      && (dotted || alone || groupFromList || !isGroup(all[ns][key]))).map((ns) => `${ns}:${key}${start ? '*' : ''}`);
    const near = look(opened);
    for (const address of near.length > 0 || !dotted ? near : look(Object.keys(all))) named.add(address);
  }
  return [...named].sort();
}

/**
 * The constants of a file that hold a text. `leaves`: it is used outside the templates of the file, so nobody here
 * can tell what follows it.
 * @param {ts.SourceFile} tree
 */
function textConstants(tree) {
  /** @type {Map<string, { text: string, node: ts.Node, leaves: boolean }>} */ const constants = new Map();
  /** @param {ts.Node} node */
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && node.parent.flags & ts.NodeFlags.Const) {
      const value = ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (ts.isStringLiteralLike(value)) {
        const exported = ts.isVariableStatement(node.parent.parent) && (node.parent.parent.modifiers?.some((one) => one.kind === ts.SyntaxKind.ExportKeyword) ?? false);
        // Two constants of one name: which one a template means is not followed.
        if (constants.has(node.name.text)) constants.set(node.name.text, { text: '', node: tree, leaves: true });
        else constants.set(node.name.text, { text: value.text, node: value, leaves: exported });
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(tree);
  for (const [name, { node }] of constants) if (node === tree) constants.delete(name);
  /** @param {ts.Node} node */
  const use = (node) => {
    const constant = ts.isIdentifier(node) ? constants.get(node.text) : undefined;
    if (constant && !ts.isTemplateSpan(node.parent) && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)) constant.leaves = true;
    ts.forEachChild(node, use);
  };
  use(tree);
  return constants;
}

/**
 * Does the catalogue have this text, this group or, with `start`, a text that begins like this?
 * @param {Record<string, unknown>} texts @param {string} key @param {boolean} start
 */
function isThere(texts, key, start) {
  const path = key.split('.');
  const name = (/** @type {string} */ (path.pop())) + (start ? '*' : '');
  /** @type {any} */ let at = texts;
  for (const part of path) at = isGroup(at) && Object.hasOwn(at, part) ? at[part] : undefined;
  return isGroup(at) && Object.keys(at).some((one) => fits(one, name));
}

/**
 * An Astro page is drawn on the server alone. A key that it hands to an island has to come with the island.
 * @param {string} source @param {string} rel path of the page below `src` @param {Catalogues} all
 * @returns {Record<string, string[]>} by component, without the ending of its file
 */
export function namedByPage(source, rel, all) {
  const keys = [...new Set([...source.matchAll(/['"`]([A-Za-z]\w*):([\w.-]+)['"`]/g)].filter(([, ns, key]) => all[ns] && isThere(all[ns], key, false)).map(([, ns, key]) => `${ns}:${key}`))].sort();
  if (keys.length === 0) return {};
  const alive = new Set([...source.matchAll(/<([A-Z]\w*)\b(?:[^>]|=>)*?\sclient:/g)].map(([, name]) => name));
  return Object.fromEntries([...source.matchAll(/^import\s+(?:\{([^}]+)\}|(\w+))\s+from\s+['"]((?:@\/|\.)[^'"]+)['"]/gm)]
    .filter(([, several, one]) => (several ?? one).split(',').some((name) => alive.has(name.trim().split(/\s+as\s+/).at(-1) ?? '')))
    .map(([, , , from]) => [(from.startsWith('@/') ? from.slice(2) : posix.join(posix.dirname(rel), from)).replace(/\.tsx?$/, ''), keys]));
}

/** The same for all pages and layouts together. @param {Catalogues} all */
export function pagesTexts(all) {
  /** @type {Record<string, string[]>} */ const found = {};
  for (const folder of ['pages', 'layouts']) {
    for (const entry of readdirSync(join(SRC, folder), { recursive: true, encoding: 'utf8' })) {
      if (!entry.endsWith('.astro')) continue;
      const rel = `${folder}/${entry.replaceAll('\\', '/')}`;
      for (const [component, keys] of Object.entries(namedByPage(readFileSync(join(SRC, rel), 'utf8'), rel, all))) found[component] = [...new Set([...(found[component] ?? []), ...keys])].sort();
    }
  }
  return found;
}
