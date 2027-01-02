/**
 * Finds buttons, links and fields that have no name for a screen reader, by
 * reading the source with the TypeScript parser. Used by
 * `controls-have-names.test.ts`, which says what to do about a hit.
 *
 * Three kinds of place:
 * - `control`: a `<button>`, an `<a>`, an `<input type="button|image">`, or a
 *   part of the shared kit that draws one (`KIT_CONTROLS`), that shows only icons
 *   or nothing and has no `aria-label`, `aria-labelledby` or `title`;
 * - `field`: an `<input>`, `<select>` or `<textarea>` with no `<label>` around it,
 *   no `id` that a `htmlFor` names, and no `aria-label` or `aria-labelledby` (a
 *   `placeholder` is no name);
 * - `english`: a name, or the text of a `<label>`, that is written in the code and not in the language files.
 *
 * A place that the parser cannot decide is never reported. It is returned in
 * `undecided` with the reason, so that the gap can be counted:
 * - `spread`: an unnamed element takes properties from a value that is not spelled out here;
 * - `content`: what stands in the button comes from a variable, a prop or a call;
 * - `wrapper`: a component around the field may draw the label;
 * - `id`: the field takes its `id` from outside, so the label may be there too.
 */
import { posix } from 'node:path';
import ts from 'typescript';

export type PlaceKind = 'control' | 'field' | 'english';
export type UndecidedReason = 'spread' | 'content' | 'wrapper' | 'id';

export interface Place {
  rel: string;
  line: number;
  kind: PlaceKind;
  /** The component that draws it, or `(file)`. */
  component: string;
  /** The start of the element, on one line. */
  snippet: string;
}

export interface Undecided {
  rel: string;
  line: number;
  reason: UndecidedReason;
}

export interface Scan {
  places: Place[];
  undecided: Undecided[];
  /** How many buttons, links and fields were looked at. */
  checked: number;
}

/** Parts of the shared kit that draw one button or link, and the properties that name it. */
const KIT_CONTROLS: Record<string, { file: string; names: string[] }> = {
  HashLink: { file: 'components/shared/HashLink.tsx', names: ['aria-label', 'aria-labelledby', 'title'] },
  Switch: { file: 'components/shared/Switch.tsx', names: ['ariaLabel', 'title'] },
};

/** Folders of the shared kit that lay out a page: what they are given never stands inside a label of theirs. */
const LAYOUT_PARTS = /^components\/shared\/(?:list|record|states)\//;

/** Components outside the shared kit that hand their properties on to one field: their uses are checked. */
const DRAFT_INPUTS = 'components/configurationPolicies/featureTabs/DraftInputs.tsx';
const FIELD_PARTS: Record<string, string> = { NumberInput: DRAFT_INPUTS, CommaListInput: DRAFT_INPUTS };

const FIELD_TAGS = new Set(['input', 'select', 'textarea']);
const MAX_DEPTH = 6;
/** Components and constants to go through on the way up from a field; circles are cut before this. */
const MAX_CLIMB = 40;

/** Names of products and units, the same in every language. A missing one is added here, not to the list of places. */
const NOT_A_WORD = new RegExp(
  `^(?:${[
    'Breeze', 'Wisp', 'Microsoft(?: 365)?', 'Windows', 'Linux', 'macOS', 'Android', 'Ubuntu', 'Docker', 'Hyper-V', 'VMware',
    'GitHub', 'GitLab', 'Google(?: Workspace)?', 'Azure', 'Entra(?: ID)?', 'Cloudflare', 'Okta', 'Duo', 'Slack', 'Teams',
    'Discord', 'Telegram', 'PagerDuty', 'Pushover', 'Twilio', 'Outlook', 'Gmail', 'OneDrive', 'SharePoint', 'Dropbox',
    'Huntress', 'SentinelOne', 'CrowdStrike', 'Bitdefender', 'Sophos', 'Defender', 'UniFi', 'Veeam', 'Datto', 'Pax8',
    'TD Synnex', 'QuickBooks', 'Xero', 'Stripe', 'ConnectWise', 'Autotask', 'HaloPSA', 'NinjaOne', 'Atera', 'Jira',
    'Zendesk', 'Freshdesk', 'PowerShell', 'Python', 'Bash', 'Markdown', 'webhook', 'min', 'sec', 'ms', 'px', '[kMG]bps',
  ].join('|')})$`,
  'i',
);

type Opening = ts.JsxOpeningElement | ts.JsxSelfClosingElement;
type FunctionNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;
/** `some`: always has a name. `none`: never has one. `maybe`: not decided here. */
type Content = 'some' | 'none' | 'maybe';
/** `some`: a label in some places and none in others. `maybe`: cannot be followed. */
type Around = 'label' | 'some' | 'maybe' | 'none';
interface Definition {
  rel: string;
  fn: FunctionNode;
}

const isOpening = (node: ts.Node): node is Opening => ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node);
const isFunctionNode = (node: ts.Node): node is FunctionNode =>
  ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node);
const isComponentName = (name: string) => /^[A-Z]/.test(name);
const hasLetters = (text: string) => /[\p{L}\p{N}]/u.test(text);
const isMissing = (expr: ts.Expression) =>
  expr.kind === ts.SyntaxKind.NullKeyword ||
  expr.kind === ts.SyntaxKind.FalseKeyword ||
  expr.kind === ts.SyntaxKind.TrueKeyword ||
  (ts.isIdentifier(expr) && expr.text === 'undefined');

function bare(expr: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr) || ts.isSatisfiesExpression(expr)
  ) expr = expr.expression;
  return expr;
}

function bindsName(name: ts.BindingName, text: string): boolean {
  if (ts.isIdentifier(name)) return name.text === text;
  return name.elements.some((el) => ts.isBindingElement(el) && bindsName(el.name, text));
}

function operatorOf(expr: ts.Expression): ts.SyntaxKind | null {
  return ts.isBinaryExpression(expr) ? expr.operatorToken.kind : null;
}
const isEither = (kind: ts.SyntaxKind | null) => kind === ts.SyntaxKind.BarBarToken || kind === ts.SyntaxKind.QuestionQuestionToken;

const openingOf = (node: ts.JsxElement | ts.JsxSelfClosingElement): Opening => (ts.isJsxElement(node) ? node.openingElement : node);
const childrenOf = (opening: Opening): readonly ts.JsxChild[] => (ts.isJsxOpeningElement(opening) ? opening.parent.children : []);

function attribute(opening: Opening, name: string): ts.JsxAttribute | undefined {
  return opening.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === name);
}

/** The value of an attribute; `true` for one without a value. */
function valueOf(attr: ts.JsxAttribute): ts.Expression | true {
  const init = attr.initializer;
  if (!init) return true;
  if (ts.isJsxExpression(init)) return init.expression ? bare(init.expression) : true;
  return init as ts.Expression;
}

function literal(attr: ts.JsxAttribute | undefined): string | undefined {
  const value = attr && valueOf(attr);
  return value && value !== true && ts.isStringLiteralLike(value) ? value.text : undefined;
}

function isOn(attr: ts.JsxAttribute | undefined): boolean {
  if (!attr) return false;
  const value = valueOf(attr);
  return value === true || value.kind === ts.SyntaxKind.TrueKeyword || (ts.isStringLiteralLike(value) && value.text === 'true');
}

/** The words written out in an expression that becomes a name; calls such as `t('key')` are not looked into. */
function writtenTexts(expr: ts.Expression, out: string[] = []): string[] {
  expr = bare(expr);
  if (ts.isStringLiteralLike(expr)) out.push(expr.text);
  else if (ts.isTemplateExpression(expr)) out.push(expr.head.text, ...expr.templateSpans.map((span) => span.literal.text));
  else if (ts.isConditionalExpression(expr)) {
    writtenTexts(expr.whenTrue, out);
    writtenTexts(expr.whenFalse, out);
  } else if (ts.isBinaryExpression(expr)) {
    const kind = operatorOf(expr);
    if (isEither(kind) || kind === ts.SyntaxKind.PlusToken) writtenTexts(expr.left, out);
    if (isEither(kind) || kind === ts.SyntaxKind.PlusToken || kind === ts.SyntaxKind.AmpersandAmpersandToken) writtenTexts(expr.right, out);
  }
  return out;
}

/** A word of a language, and not an address, a file name, an abbreviation or the name of a product. */
function isEnglish(text: string): boolean {
  const clean = text.trim();
  if (NOT_A_WORD.test(clean) || /:\/\/|@|^\S*[._/\\]\S*$/.test(clean)) return false;
  return /(?:^|[\s("'])[A-Za-z]?[a-z]{2,}/.test(clean);
}

/**
 * `sources` is the whole tree to look at: path relative to `apps/web/src` → text.
 * With `only`, places are searched in these files; the others are read to follow imports.
 */
export function scanControlNames(sources: ReadonlyMap<string, string>, only?: readonly string[]): Scan {
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (rel: string): ts.SourceFile => {
    let file = parsed.get(rel);
    if (!file) {
      file = ts.createSourceFile(rel, sources.get(rel)!, ts.ScriptTarget.Latest, true, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      parsed.set(rel, file);
    }
    return file;
  };
  const relOf = (node: ts.Node) => node.getSourceFile().fileName;

  // ── Where a name comes from ────────────────────────────────────────────────

  interface FileNames {
    /** Top-level functions and constants. */
    local: Map<string, ts.Node>;
    imports: Map<string, { from: string; name: string }>;
    reexports: { from: string; name?: string; as?: string }[];
    defaultName?: ts.Node | string;
  }
  const names = new Map<string, FileNames>();

  function namesOf(rel: string): FileNames {
    const known = names.get(rel);
    if (known) return known;
    const out: FileNames = { local: new Map(), imports: new Map(), reexports: [] };
    names.set(rel, out);
    for (const st of parse(rel).statements) {
      if (ts.isFunctionDeclaration(st)) {
        if (st.name) out.local.set(st.name.text, st);
        if (st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) out.defaultName = st;
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) out.local.set(d.name.text, d.initializer);
      } else if (ts.isExportAssignment(st)) {
        out.defaultName = ts.isIdentifier(st.expression) ? st.expression.text : st.expression;
      } else if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
        const from = st.moduleSpecifier.text;
        const clause = st.importClause;
        if (clause?.name) out.imports.set(clause.name.text, { from, name: 'default' });
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) out.imports.set(el.name.text, { from, name: (el.propertyName ?? el.name).text });
        }
      } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        const from = st.moduleSpecifier.text;
        if (st.exportClause && ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) out.reexports.push({ from, name: (el.propertyName ?? el.name).text, as: el.name.text });
        } else if (!st.exportClause) out.reexports.push({ from });
      }
    }
    return out;
  }

  function moduleFile(rel: string, spec: string): string | null {
    const base = spec.startsWith('@/') ? spec.slice(2) : spec.startsWith('.') ? posix.join(posix.dirname(rel), spec) : null;
    if (base === null) return null;
    return [base, `${base}.tsx`, `${base}.ts`, `${base}/index.ts`, `${base}/index.tsx`].find((f) => sources.has(f)) ?? null;
  }

  /** The function behind a component, also inside `memo(…)` and `forwardRef(…)`. */
  function functionIn(node: ts.Node | undefined, depth = 0): FunctionNode | null {
    if (!node || depth > MAX_DEPTH) return null;
    if (isFunctionNode(node)) return node;
    if (depth && ts.isIdentifier(node)) return functionIn(namesOf(relOf(node)).local.get(node.text), depth + 1);
    if (ts.isCallExpression(node) && /(?:^|\.)(?:memo|forwardRef)$/.test(node.expression.getText())) return functionIn(node.arguments[0], depth + 1);
    return null;
  }

  const definitions = new Map<string, Definition | null>();
  function exported(rel: string, name: string, depth: number): Definition | null {
    if (depth > MAX_DEPTH) return null;
    const file = namesOf(rel);
    if (name === 'default') {
      if (typeof file.defaultName === 'string') return definition(rel, file.defaultName, depth + 1);
      const fn = functionIn(file.defaultName);
      return fn && { rel, fn };
    }
    if (file.local.has(name) || file.imports.has(name)) return definition(rel, name, depth + 1);
    for (const re of file.reexports) {
      if (re.as !== undefined && re.as !== name) continue;
      const target = moduleFile(rel, re.from);
      const found = target && exported(target, re.name ?? name, depth + 1);
      if (found) return found;
    }
    return null;
  }
  function definition(rel: string, name: string, depth = 0): Definition | null {
    const key = `${rel}#${name}`;
    const known = definitions.get(key);
    if (known !== undefined) return known;
    definitions.set(key, null); // a circle of re-exports finds nothing
    const file = namesOf(rel);
    let found: Definition | null = null;
    const local = functionIn(file.local.get(name));
    if (local) found = { rel, fn: local };
    else {
      const imported = file.imports.get(name);
      const target = imported && moduleFile(rel, imported.from);
      if (target) found = exported(target, imported.name, depth + 1);
    }
    definitions.set(key, found);
    return found;
  }

  /** The value of a `const` that can be seen from `at`, or the function or parameter that declares the name. */
  function declared(at: ts.Node, name: string): { node: ts.Node; param: boolean } | null {
    for (let scope: ts.Node | undefined = at.parent; scope; scope = scope.parent) {
      if (isFunctionNode(scope)) {
        for (const p of scope.parameters) if (bindsName(p.name, name)) return { node: p, param: true };
      }
      if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
        for (const st of scope.statements) {
          if (ts.isFunctionDeclaration(st) && st.name?.text === name) return { node: st, param: false };
          if (!ts.isVariableStatement(st)) continue;
          const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
          for (const d of st.declarationList.declarations) {
            if (ts.isIdentifier(d.name) && d.name.text === name) return { node: isConst && d.initializer ? d.initializer : d, param: false };
            if (bindsName(d.name, name)) return { node: d, param: false };
          }
        }
      }
    }
    return null;
  }

  // ── What a screen reader finds inside an element ───────────────────────────

  const allOf = (parts: Content[]): Content =>
    parts.includes('some') ? 'some' : parts.includes('maybe') ? 'maybe' : 'none';
  const oneOf = (parts: Content[]): Content => (parts.every((p) => p === parts[0]) ? (parts[0] ?? 'none') : 'maybe');

  function named(opening: Opening, attrs: readonly string[]): boolean {
    return attrs.some((name) => {
      const attr = attribute(opening, name);
      if (!attr) return false;
      const value = valueOf(attr);
      return value === true || !(isMissing(value) || (ts.isStringLiteralLike(value) && value.text.trim() === ''));
    });
  }

  function isIcon(at: ts.Node, name: string, depth = 0): boolean {
    if (namesOf(relOf(at)).imports.get(name)?.from === 'lucide-react') return true;
    const found = depth < MAX_DEPTH ? declared(at, name) : null;
    return !!found && !found.param && ts.isExpression(found.node) && isIconExpression(found.node, depth + 1);
  }
  function isIconExpression(expr: ts.Expression, depth: number): boolean {
    expr = bare(expr);
    if (ts.isConditionalExpression(expr)) return isIconExpression(expr.whenTrue, depth) && isIconExpression(expr.whenFalse, depth);
    return ts.isIdentifier(expr) && isIcon(expr, expr.text, depth);
  }

  function returnsOf(fn: FunctionNode): ts.Expression[] {
    if (!fn.body) return [];
    if (!ts.isBlock(fn.body)) return [fn.body];
    const out: ts.Expression[] = [];
    const visit = (node: ts.Node) => {
      if (isFunctionNode(node)) return;
      if (ts.isReturnStatement(node) && node.expression) out.push(node.expression);
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(fn.body, visit);
    return out;
  }

  function contentOfExpression(expr: ts.Expression, depth: number): Content {
    expr = bare(expr);
    if (depth > MAX_DEPTH) return 'maybe';
    if (ts.isStringLiteralLike(expr)) return hasLetters(expr.text) ? 'some' : 'none';
    if (ts.isNumericLiteral(expr)) return 'some';
    if (isMissing(expr)) return 'none';
    if (ts.isTemplateExpression(expr)) {
      return [expr.head.text, ...expr.templateSpans.map((s) => s.literal.text)].some(hasLetters) ? 'some' : 'maybe';
    }
    if (ts.isJsxElement(expr) || ts.isJsxSelfClosingElement(expr)) return contentOfElement(openingOf(expr), depth + 1);
    if (ts.isJsxFragment(expr)) return contentOfChildren(expr.children, depth + 1);
    if (ts.isConditionalExpression(expr)) {
      return oneOf([contentOfExpression(expr.whenTrue, depth), contentOfExpression(expr.whenFalse, depth)]);
    }
    if (ts.isBinaryExpression(expr)) {
      const kind = operatorOf(expr);
      if (kind === ts.SyntaxKind.AmpersandAmpersandToken) return contentOfExpression(expr.right, depth) === 'none' ? 'none' : 'maybe';
      if (isEither(kind)) return allOf([contentOfExpression(expr.left, depth), contentOfExpression(expr.right, depth)]);
      return 'maybe';
    }
    if (ts.isCallExpression(expr)) return /(?:^|\.)t$/.test(expr.expression.getText()) ? 'some' : 'maybe';
    if (ts.isIdentifier(expr)) {
      const found = declared(expr, expr.text);
      return found && !found.param && ts.isExpression(found.node) ? contentOfExpression(found.node, depth + 1) : 'maybe';
    }
    return 'maybe';
  }

  function contentOfChildren(children: readonly ts.JsxChild[], depth: number, skip?: ts.Node): Content {
    return allOf(
      children.map((child) => {
        if (child === skip) return 'none';
        if (ts.isJsxText(child)) return hasLetters(child.text) ? 'some' : 'none';
        if (ts.isJsxExpression(child)) return child.expression ? contentOfExpression(child.expression, depth) : 'none';
        if (ts.isJsxFragment(child)) return contentOfChildren(child.children, depth + 1);
        return contentOfElement(openingOf(child), depth + 1);
      }),
    );
  }

  function contentOfElement(opening: Opening, depth: number): Content {
    if (isOn(attribute(opening, 'aria-hidden'))) return 'none';
    // `hidden sm:inline`: no name in a narrow window.
    if ((literal(attribute(opening, 'className')) ?? '').split(/\s+/).includes('hidden')) return 'none';
    if (named(opening, ['aria-label', 'aria-labelledby', 'title'])) return 'some';
    const tag = opening.tagName.getText();
    const spread = spreadOf(opening) === 'plain' ? 'none' : 'maybe';
    const inner = allOf([contentOfChildren(childrenOf(opening), depth), spread]);
    if (/^[a-z]/.test(tag) && !tag.includes('.')) {
      if (tag === 'svg') return /<title\b/.test(opening.parent.getText()) ? 'some' : spread;
      if (tag === 'img') return named(opening, ['alt']) ? 'some' : spread;
      if (FIELD_TAGS.has(tag)) return 'maybe';
      return attribute(opening, 'dangerouslySetInnerHTML') || attribute(opening, 'children') ? 'maybe' : inner;
    }
    if (tag === 'Trans') return 'some';
    if (/(?:^|\.)Fragment$/.test(tag)) return inner;
    if (isIcon(opening, tag)) return spread;
    if (inner === 'some') return 'some';
    const component = depth <= MAX_DEPTH ? definition(relOf(opening), tag) : null;
    const returned = component ? returnsOf(component.fn) : [];
    return returned.length ? oneOf(returned.map((r) => contentOfExpression(r, depth + 1))) : 'maybe';
  }

  // ── Properties that are not spelled out at the element ─────────────────────

  const NAMING = new Set(['aria-label', 'aria-labelledby', 'title', 'id', 'children', 'dangerouslySetInnerHTML']);

  /** Whether the spread properties certainly leave the name alone. */
  function spreadOf(opening: Opening): 'plain' | 'maybe' {
    return opening.attributes.properties.every((p) => !ts.isJsxSpreadAttribute(p) || isPlain(p.expression, 0)) ? 'plain' : 'maybe';
  }
  function isPlain(expr: ts.Expression, depth: number): boolean {
    expr = bare(expr);
    if (depth > MAX_DEPTH) return false;
    if (isMissing(expr)) return true;
    if (ts.isObjectLiteralExpression(expr)) {
      return expr.properties.every((p) => {
        if (ts.isSpreadAssignment(p)) return isPlain(p.expression, depth + 1);
        return !!p.name && !ts.isComputedPropertyName(p.name) && !NAMING.has(ts.isStringLiteralLike(p.name) ? p.name.text : p.name.getText());
      });
    }
    if (ts.isConditionalExpression(expr)) return isPlain(expr.whenTrue, depth) && isPlain(expr.whenFalse, depth);
    if (operatorOf(expr) === ts.SyntaxKind.AmpersandAmpersandToken) return isPlain((expr as ts.BinaryExpression).right, depth);
    if (ts.isIdentifier(expr)) {
      const found = declared(expr, expr.text);
      return !!found && !found.param && ts.isExpression(found.node) && isPlain(found.node, depth + 1);
    }
    // `register` of react-hook-form gives name, ref and handlers, never a label or an id.
    if (ts.isCallExpression(expr) && /(?:^|\.)register$/.test(expr.expression.getText())) {
      return [...namesOf(relOf(expr)).imports.values()].some((i) => i.from === 'react-hook-form');
    }
    return false;
  }

  // ── The label around an element ────────────────────────────────────────────

  /** Every place where a component is used, under whatever name it was imported. */
  let uses: Map<FunctionNode, Opening[]> | null = null;
  function usesOf(fn: FunctionNode): Opening[] {
    if (!uses) {
      uses = new Map();
      for (const rel of sources.keys()) {
        if (!rel.endsWith('.tsx')) continue;
        visitOpenings(parse(rel), (opening) => {
          const tag = opening.tagName.getText();
          const used = isComponentName(tag) ? definition(rel, tag)?.fn : undefined;
          if (!used) return;
          const known = uses!.get(used);
          if (known) known.push(opening);
          else uses!.set(used, [opening]);
        });
      }
    }
    return uses.get(fn) ?? [];
  }

  const wrapping = new Map<string, Around>();
  /** Whether a component draws what it gets in `prop` inside a `<label>`. */
  function around(target: Definition, prop: string, depth: number): Around {
    const key = `${target.rel}#${target.fn.pos}#${prop}`;
    const known = wrapping.get(key);
    if (known) return known;
    wrapping.set(key, 'maybe'); // while it is being looked at: a component that draws itself
    const result = aroundUncached(target, prop, depth);
    wrapping.set(key, result);
    return result;
  }
  function aroundUncached({ fn }: Definition, prop: string, depth: number): Around {
    const param = fn.parameters[0]?.name;
    if (!fn.body || !param) return 'maybe';
    if (/\b(?:cloneElement|Children)\b/.test(fn.body.getText())) return 'maybe';
    let localName: string | null = null;
    let whole: string | null = null;
    if (ts.isIdentifier(param)) {
      whole = param.text;
      // `const { toolbar } = props;`
      for (const st of ts.isBlock(fn.body) ? fn.body.statements : []) {
        if (!ts.isVariableStatement(st)) continue;
        for (const d of st.declarationList.declarations) {
          if (!ts.isObjectBindingPattern(d.name) || d.initializer?.getText() !== whole) continue;
          const el = d.name.elements.find((e) => (e.propertyName ?? e.name).getText() === prop);
          if (el && ts.isIdentifier(el.name)) localName = el.name.text;
        }
      }
    }
    else if (ts.isObjectBindingPattern(param)) {
      const el = param.elements.find((e) => !e.dotDotDotToken && (e.propertyName ?? e.name).getText() === prop);
      if (!el || !ts.isIdentifier(el.name)) return 'maybe';
      localName = el.name.text;
    }
    const found: Around[] = [];
    const visit = (node: ts.Node) => {
      const isProp = localName !== null
        ? ts.isIdentifier(node) && node.text === localName && isReference(node)
        : ts.isPropertyAccessExpression(node) && node.expression.getText() === whole && node.name.text === prop;
      if (isProp) {
        const here = climb(node, depth + 1, fn);
        if (here) found.push(here);
      }
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
    return combine(found);
  }
  const combine = (found: Around[]): Around => {
    if (found.length === 0) return 'maybe';
    if (found.every((f) => f === found[0])) return found[0];
    return found.includes('label') || found.includes('some') ? 'some' : 'maybe';
  };

  function isReference(id: ts.Identifier): boolean {
    const p = id.parent;
    if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
    if (ts.isJsxAttribute(p) || (ts.isPropertyAssignment(p) && p.name === id)) return false;
    return !ts.isBindingElement(p) && !(ts.isVariableDeclaration(p) && p.name === id) && !ts.isParameter(p);
  }

  /** The uses of a constant or a helper that holds the element, followed further up. */
  const heldBy = new Map<ts.Identifier, Around>();
  function climbUses(name: ts.Identifier, depth: number): Around {
    const known = heldBy.get(name);
    if (known) return known;
    heldBy.set(name, 'none'); // a helper that calls itself adds nothing
    const result = climbUsesUncached(name, depth);
    heldBy.set(name, result);
    return result;
  }
  function climbUsesUncached(name: ts.Identifier, depth: number): Around {
    let scope: ts.Node = name.parent.parent;
    while (scope.parent && !isFunctionNode(scope)) scope = scope.parent;
    const found: Around[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && node !== name && node.text === name.text && isReference(node)) {
        const here = climb(node, depth + 1);
        if (here) found.push(here);
      }
      ts.forEachChild(node, visit);
    };
    visit(scope);
    return combine(found);
  }

  /**
   * Walks up from an element to the component that draws it. `null`: the value
   * is only read there (a condition) and not drawn. With `within`, the walk
   * stops at that function.
   */
  function climb(start: ts.Node, depth: number, within?: FunctionNode): Around | null {
    if (depth > MAX_CLIMB) return 'maybe';
    let result: Around = 'none';
    let child: ts.Node = start;
    for (let node = start.parent; node; child = node, node = node.parent) {
      if (ts.isConditionalExpression(node) && node.condition === child) return null;
      if (ts.isBinaryExpression(node)) {
        const kind = operatorOf(node);
        if (kind === ts.SyntaxKind.EqualsToken && node.right === child && ts.isIdentifier(node.left)) {
          return nearer(result, climbUses(node.left, depth));
        }
        if (kind === ts.SyntaxKind.AmpersandAmpersandToken ? node.left === child : !isEither(kind)) return null;
      }
      if (ts.isPrefixUnaryExpression(node) || ts.isTypeOfExpression(node)) return null;
      if (ts.isIfStatement(node) && node.expression === child) return null;
      if (ts.isCallExpression(node) && node.expression !== child) {
        if (isReadOnlyCall(node, child)) return null;
        // `row(label, <input />)`: what the function does with it is not known.
        if (ts.isExpression(child) && !isFunctionNode(child) && !/(?:^|\.)(?:createPortal|memo|forwardRef|map|flatMap)$/.test(node.expression.getText())) result = nearer(result, 'maybe');
      }
      // `[{ label, control: <input /> }].map(…)`: taken out again somewhere else.
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(child) === false && node.expression === child) result = nearer(result, 'maybe');
      if (ts.isJsxElement(node) && child !== node.openingElement) {
        const tag = node.openingElement.tagName.getText();
        if (tag === 'label') {
          const empty =
            contentOfChildren(node.children, 0, child) === 'none' &&
            contentBeside(child, start) === 'none' &&
            !named(node.openingElement, ['aria-label', 'aria-labelledby', 'title']);
          if (!empty) return 'label';
        } else if (isComponentName(tag)) {
          const here = aroundTag(node.openingElement, tag, 'children', depth);
          if (here === 'label') return 'label';
          result = nearer(result, here);
        }
      }
      if (ts.isJsxAttribute(node)) {
        const opening = node.parent.parent;
        const tag = opening.tagName.getText();
        if (isComponentName(tag)) {
          const here = aroundTag(opening, tag, node.name.getText(), depth);
          if (here === 'label') return 'label';
          result = nearer(result, here);
        } else return null; // an attribute of a plain element draws nothing
        // The element itself stands inside whatever is around the component.
      }
      if (node === within) return result;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && !isComponentName(node.name.text)) {
        return nearer(result, climbUses(node.name, depth));
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) return nearer(result, aroundComponent(functionIn(node.initializer), depth));
      if (ts.isFunctionDeclaration(node)) {
        if (!node.name) return result;
        return nearer(result, isComponentName(node.name.text) ? aroundComponent(node, depth) : climbUses(node.name, depth));
      }
    }
    return result;
  }
  const ORDER: Around[] = ['none', 'maybe', 'some', 'label'];
  const nearer = (a: Around, b: Around): Around => (ORDER.indexOf(a) > ORDER.indexOf(b) ? a : b);

  /** The rest of the label's child that holds the element, for `<label><span>Name <input /></span></label>`. */
  function contentBeside(top: ts.Node, start: ts.Node): Content {
    const parts: Content[] = [];
    for (let child = start, node = start.parent; child !== top && node; child = node, node = node.parent) {
      if (ts.isJsxElement(node) || ts.isJsxFragment(node)) parts.push(contentOfChildren(node.children, 0, child));
      else if (!ts.isJsxExpression(node) && !ts.isParenthesizedExpression(node)) parts.push('maybe');
    }
    return allOf(parts);
  }

  /** `useEffect(() => …, [children])` and the like read a value and draw nothing. */
  function isReadOnlyCall(call: ts.CallExpression, child: ts.Node): boolean {
    return ts.isExpression(child) && !isFunctionNode(child) && /^(?:Boolean|String|use\w+|cn|set[A-Z]\w*)$/.test(call.expression.getText());
  }

  function aroundTag(opening: Opening, tag: string, prop: string, depth: number): Around {
    if (/(?:^|\.)(?:Fragment|Suspense|\w*Provider)$/.test(tag)) return 'none';
    const target = definition(relOf(opening), tag);
    if (!target) return 'maybe';
    return LAYOUT_PARTS.test(target.rel) ? 'none' : around(target, prop, depth);
  }

  const componentUse = new Map<FunctionNode, Around>();
  /** Components being looked at, and those of them that were met again on the way. */
  const open = new Set<FunctionNode>();
  const metAgain = new Set<FunctionNode>();
  /** Whether the component itself is put inside a label where it is used: always, never, or now and then. */
  function aroundComponent(fn: FunctionNode | null, depth: number): Around {
    if (!fn) return 'maybe';
    const known = componentUse.get(fn);
    if (known) return known;
    if (open.has(fn)) {
      metAgain.add(fn);
      return 'none'; // a component that draws itself adds nothing
    }
    open.add(fn);
    // Only a label there counts, or a wrapper that is given one. A page somewhere above that
    // cannot be followed must not hide the field, or a change there would bring it up here.
    const places = usesOf(fn).map((use): Around => {
      const here = climb(ts.isJsxOpeningElement(use) ? use.parent : use, depth + 1) ?? 'none';
      return here === 'maybe' && !insideLabelLike(use) ? 'none' : here;
    });
    const result = places.length ? combine(places) : 'none';
    open.delete(fn);
    metAgain.delete(fn);
    // Half an answer, from within a circle, is not kept.
    if (metAgain.size === 0) componentUse.set(fn, result);
    return result;
  }

  // ── `id` and `htmlFor` ─────────────────────────────────────────────────────

  function componentOf(node: ts.Node): { name: string; node: ts.Node } {
    for (let at = node.parent; at; at = at.parent) {
      if (ts.isFunctionDeclaration(at) && at.name && isComponentName(at.name.text)) return { name: at.name.text, node: at };
      if (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name) && isComponentName(at.name.text)) return { name: at.name.text, node: at };
    }
    return { name: '(file)', node: node.getSourceFile() };
  }

  /** The forms in which an id can be written: itself, each side of a choice, the constant behind it. */
  function idForms(expr: ts.Expression, depth = 0): string[] {
    expr = bare(expr);
    if (ts.isStringLiteralLike(expr)) return [JSON.stringify(expr.text)];
    const out = [expr.getText().replace(/\s+/g, '')];
    if (ts.isConditionalExpression(expr)) out.push(...idForms(expr.whenTrue, depth), ...idForms(expr.whenFalse, depth));
    else if (ts.isBinaryExpression(expr) && isEither(operatorOf(expr))) out.push(...idForms(expr.left, depth), ...idForms(expr.right, depth));
    else if (ts.isIdentifier(expr) && depth < MAX_DEPTH) {
      const found = declared(expr, expr.text);
      if (found && !found.param && ts.isExpression(found.node)) out.push(...idForms(found.node, depth + 1));
    }
    return out.filter((form) => form !== 'undefined' && form !== 'null');
  }

  /** What stands in `htmlFor`, and in properties such as `id` or `fieldId` of a component that may pass it to its label. */
  const idCache = new Map<ts.Node, { labels: Set<string>; passed: Set<string> }>();
  function idsIn(scope: ts.Node) {
    let out = idCache.get(scope);
    if (!out) {
      out = { labels: new Set(), passed: new Set() };
      idCache.set(scope, out);
      visitOpenings(scope, (opening) => {
        const isComponent = isComponentName(opening.tagName.getText());
        for (const attr of opening.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) continue;
          const name = attr.name.getText();
          const value = valueOf(attr);
          if (value === true) continue;
          if (name === 'htmlFor') idForms(value).forEach((f) => out!.labels.add(f));
          else if (isComponent && /(?:^id|Id|For)$/.test(name)) idForms(value).forEach((f) => out!.passed.add(f));
        }
      });
    }
    return out;
  }

  /** An id that is made from what the component, or the function that draws the field, was given. */
  function idComesFromOutside(expr: ts.Expression): boolean {
    let outside = false;
    const visit = (node: ts.Node, depth: number) => {
      if (outside || depth > MAX_DEPTH) return;
      if (ts.isIdentifier(node) && isReference(node)) {
        const found = declared(node, node.text);
        if (found?.param) {
          const call = found.node.parent.parent;
          const isLoop = ts.isCallExpression(call) && /\.(?:map|flatMap)$/.test(call.expression.getText());
          if (!isLoop) outside = true;
        } else if (found && ts.isExpression(found.node)) visit(found.node, depth + 1);
        else if (!(ts.isCallExpression(node.parent) && node.parent.expression === node)) outside = true;
      }
      ts.forEachChild(node, (child) => visit(child, depth));
    };
    visit(expr, 0);
    return outside;
  }

  function labelById(opening: Opening): 'label' | 'none' | 'id' {
    const attr = attribute(opening, 'id');
    const value = attr && valueOf(attr);
    if (!value || value === true) return 'none';
    const forms = idForms(value);
    const own = idsIn(componentOf(opening).node);
    if (forms.some((f) => own.labels.has(f))) return 'label';
    if (forms.some((f) => own.passed.has(f))) return 'id';
    // A label in another component of the file: the same written id, and any id that was handed on.
    const file = idsIn(opening.getSourceFile());
    if (forms.some((f) => f.startsWith('"') && (file.labels.has(f) || file.passed.has(f)))) return 'label';
    return idComesFromOutside(value) ? 'id' : 'none';
  }

  // ── The elements ───────────────────────────────────────────────────────────

  /** Not shown to a screen reader: nothing to name. */
  function isHidden(opening: Opening): boolean {
    const isOff = (el: Opening) => {
      if (isOn(attribute(el, 'aria-hidden')) || isOn(attribute(el, 'hidden'))) return true;
      const classes = (literal(attribute(el, 'className')) ?? '').split(/\s+/);
      return classes.includes('hidden') && !classes.some((c) => /:(?:block|flex|grid|contents|inline|table)/.test(c));
    };
    if (isOff(opening)) return true;
    for (let node: ts.Node = opening.parent; node; node = node.parent) {
      if (ts.isJsxElement(node) && isOff(node.openingElement)) return true;
    }
    return false;
  }

  const scan: Scan = { places: [], undecided: [], checked: 0 };

  function check(opening: Opening): void {
    const tag = opening.tagName.getText();
    const rel = relOf(opening);
    const place = (kind: PlaceKind): Place => ({
      rel,
      line: opening.getSourceFile().getLineAndCharacterOfPosition(opening.getStart()).line + 1,
      kind,
      component: componentOf(opening).name,
      snippet: opening.getText().replace(/\s+/g, ' ').slice(0, 110),
    });
    if (tag === 'label') {
      if (writesEnglish(opening)) scan.places.push(place('english'));
      return;
    }
    const kit = KIT_CONTROLS[tag];
    const isKit = !!kit && rel !== kit.file && definition(rel, tag)?.rel === kit.file;
    const type = attribute(opening, 'type');
    const typeText = literal(type);
    const isButtonInput = tag === 'input' && (typeText === 'button' || typeText === 'image');
    const isFieldPart = !!FIELD_PARTS[tag] && definition(rel, tag)?.rel === FIELD_PARTS[tag];
    const isField = (FIELD_TAGS.has(tag) && !isButtonInput) || isFieldPart;
    if (!isKit && !isField && !isButtonInput && tag !== 'button' && tag !== 'a') return;
    // A place to jump to, not a link.
    if (tag === 'a' && !attribute(opening, 'href') && !attribute(opening, 'onClick') && spreadOf(opening) === 'plain') return;
    // The browser names a submit and a reset; a type that is chosen may be `hidden`.
    if (tag === 'input' && (typeText === 'hidden' || typeText === 'submit' || typeText === 'reset')) return;
    if (type && typeText === undefined && writtenTexts(valueOf(type) as ts.Expression).includes('hidden')) return;
    if (isHidden(opening)) return;
    scan.checked++;

    const report = (kind: PlaceKind): void => {
      scan.places.push(place(kind));
    };
    const leave = (reason: UndecidedReason) => {
      const { line } = place('field');
      scan.undecided.push({ rel, line, reason });
    };

    const nameAttrs = isKit ? kit.names : isField ? ['aria-label', 'aria-labelledby'] : ['aria-label', 'aria-labelledby', 'title'];
    const isNamed = named(opening, nameAttrs);
    const content: Content = isField
      ? 'none'
      : isButtonInput
        ? (named(opening, [typeText === 'image' ? 'alt' : 'value']) ? 'some' : 'none')
        : contentOfChildren(childrenOf(opening), 0);

    if (isNamed || content === 'some') {
      if (englishName(opening, nameAttrs, isField)) report('english');
      return;
    }
    const byId = isKit ? 'none' : labelById(opening);
    if (byId === 'label') return;
    if (isField) {
      if (spreadOf(opening) !== 'plain') return leave('spread');
      const labelled = climb(ts.isJsxOpeningElement(opening) ? opening.parent : opening, 0) ?? 'maybe';
      if (labelled === 'label') return;
      if (labelled !== 'none') return leave('wrapper');
      if (byId === 'id') return leave('id');
      return report('field');
    }
    if (childrenOf(opening).length === 0 && isHandedOn(opening)) return leave('content');
    if (spreadOf(opening) !== 'plain' || attribute(opening, 'children') || attribute(opening, 'dangerouslySetInnerHTML')) return leave('spread');
    if (content === 'maybe') return leave('content');
    const labelled = climb(ts.isJsxOpeningElement(opening) ? opening.parent : opening, 0) ?? 'maybe';
    if (labelled === 'label') return;
    if (labelled === 'some' || (labelled === 'maybe' && insideLabelLike(opening))) return leave('wrapper');
    if (byId === 'id') return leave('id');
    report('control');
  }

  /** `<Trans components={{ link: <a href="…" /> }} />`: the component puts the words in. */
  function isHandedOn(opening: Opening): boolean {
    for (let node: ts.Node = opening.parent; node && !isFunctionNode(node); node = node.parent) {
      if (ts.isJsxAttribute(node)) return isComponentName(node.parent.parent.tagName.getText());
      if (ts.isJsxElement(node)) return false;
    }
    return false;
  }

  /** A button takes a name from a `<label>` only when it is the label's control: a wrapper counts when it is given a label. */
  function insideLabelLike(opening: Opening): boolean {
    for (let node: ts.Node = opening.parent; node; node = node.parent) {
      if (ts.isJsxElement(node) && isComponentName(node.openingElement.tagName.getText()) && attribute(node.openingElement, 'label')) return true;
    }
    return false;
  }

  /** The words of the first source that names the element, when they are written in the code. */
  function englishName(opening: Opening, nameAttrs: readonly string[], isField: boolean): boolean {
    for (const name of nameAttrs) {
      if (name === 'aria-labelledby') continue;
      const attr = attribute(opening, name);
      const value = attr && valueOf(attr);
      if (!value || value === true) continue;
      if (name === 'title' && contentOfChildren(childrenOf(opening), 0) !== 'none') continue;
      return writtenTexts(value).some(isEnglish);
    }
    return !isField && writesEnglish(opening);
  }

  /** Whether the text inside an element is written in the code. Code samples and nested fields do not count. */
  function writesEnglish(opening: Opening): boolean {
    let found = false;
    const visit = (node: ts.Node) => {
      if (found) return;
      if (isOpening(node) && isOn(attribute(node, 'aria-hidden'))) return;
      if (ts.isJsxElement(node) && (isOn(attribute(node.openingElement, 'aria-hidden')) || /^(?:code|kbd|pre|select|button|a)$/.test(node.openingElement.tagName.getText()))) return;
      if (ts.isJsxText(node) && isEnglish(node.text)) found = true;
      if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent) && writtenTexts(node.expression).some(isEnglish)) found = true;
      if (!ts.isJsxAttribute(node)) ts.forEachChild(node, visit);
    };
    childrenOf(opening).forEach(visit);
    return found;
  }

  for (const rel of only ?? sources.keys()) {
    if (rel.endsWith('.tsx')) visitOpenings(parse(rel), check);
  }
  return scan;
}

function visitOpenings(root: ts.Node, onOpening: (opening: Opening) => void): void {
  const visit = (node: ts.Node) => {
    if (isOpening(node)) onOpening(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
}

/** One line per component and kind, with the number of its places: `path component kind count`. */
export function placeLines(places: readonly Place[]): string[] {
  const counts = new Map<string, number>();
  for (const p of places) {
    const key = `${p.rel} ${p.component} ${p.kind}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([key, count]) => `${key} ${count}`).sort();
}
