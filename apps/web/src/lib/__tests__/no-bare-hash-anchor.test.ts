/**
 * Guard (#9951): a same-page `<a href="#…">` must be a `HashLink`.
 *
 * Under Astro's `<ClientRouter />` a bare same-page hash anchor is claimed by
 * the router, which `pushState`s the new fragment without firing `hashchange`
 * — so every `hashchange` subscriber keeps rendering the old tab (#4229).
 * `HashLink` (components/shared/HashLink.tsx) assigns `location.hash` itself.
 *
 * AST check (TypeScript compiler API): any JSX `<a>` whose `href` is a string
 * literal / template / conditional starting with `#` (a bare `"#"` placeholder
 * is ignored), including variable-built forms like href={`#${x}`}.
 *
 * Second rule (#12476): an href of the form `/<hash-routed page>#…` (see
 * HASH_ROUTED_PATHS) is the same bug whenever the click happens while that page
 * is already open — the router pushStates the fragment without `hashchange`.
 * Such an anchor must call `claimSamePageHashClick` from its onClick, or be
 * exempt with the marker (e.g. it is only ever rendered on another page).
 * Other `/path#…` links are NOT flagged: whether they are same-page depends on
 * where the component renders, which a static check cannot know, and most are
 * plain cross-page links.
 *
 * Legitimate exceptions carry a `// bare-hash-anchor-exempt: <reason>` comment
 * as the last line directly above the `<a` (e.g. the element installs its own
 * click handler that sets the hash).
 *
 * Third rule: an address that the element does not spell out. The href is
 * followed through constants, helper functions (also imported ones) and `+`.
 * When it can carry a `#`, or when it cannot be followed at all (a prop, a
 * field such as `entry.href`, a function passed in), the anchor must claim the
 * click, stop its propagation (the router then never sees it and the browser
 * moves the hash itself), or be listed in `BUILT_HREF_ALLOWLIST` with the
 * reason why the link never leads to the page it stands on. Claiming is always
 * safe: `claimSamePageHashClick` leaves links to other pages alone.
 *
 * Scope: .tsx files, plain `<a>` elements. A `/path#…` written out in the
 * element is judged by the second rule only.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = resolve(__dirname, '../..'); // apps/web/src

type Violation = { line: number; snippet: string };

/** Does this expression (possibly built from variables) start with "#x"? */
function startsWithHash(expr: ts.Expression): boolean {
  if (ts.isStringLiteralLike(expr)) return /^#./.test(expr.text);
  if (ts.isTemplateExpression(expr)) {
    return expr.head.text.startsWith('#') && (expr.head.text.length > 1 || expr.templateSpans.length > 0);
  }
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) {
    return startsWithHash(expr.expression);
  }
  if (ts.isConditionalExpression(expr)) return startsWithHash(expr.whenTrue) || startsWithHash(expr.whenFalse);
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.PlusToken) {
      return ts.isStringLiteralLike(expr.left) && expr.left.text === '#' ? true : startsWithHash(expr.left);
    }
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
      return startsWithHash(expr.left) || startsWithHash(expr.right);
    }
  }
  return false;
}

/**
 * Pages whose view state is read from the hash via `hashchange` and that are
 * linked to from components which can render on the page itself, with the
 * folders those components live in (`''` = anywhere: the chat dock and its
 * cards stand on every page).
 */
const HASH_ROUTED_PATHS: Record<string, string[]> = {
  '/approvals': [''],
  '/backup': ['components/backup/'],
  '/discovery': ['components/discovery/', 'components/topology/'],
  '/settings/partner': ['components/auth/', 'components/settings/Partner'],
  '/settings/profile': ['components/layout/', 'components/settings/Profile'],
  '/tickets': ['components/tickets/', 'components/layout/'],
};

/** Does this expression start with `/<hash-routed page>#`, in a file that can stand on that page? */
function startsWithHashRoutedPath(expr: ts.Expression, file: string): boolean {
  const lead = (text: string) =>
    Object.entries(HASH_ROUTED_PATHS).some(([p, dirs]) => text.startsWith(`${p}#`) && dirs.some((dir) => file.startsWith(dir)));
  if (ts.isStringLiteralLike(expr)) return lead(expr.text);
  if (ts.isTemplateExpression(expr)) return lead(expr.head.text);
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) {
    return startsWithHashRoutedPath(expr.expression, file);
  }
  if (ts.isConditionalExpression(expr)) {
    return startsWithHashRoutedPath(expr.whenTrue, file) || startsWithHashRoutedPath(expr.whenFalse, file);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Third rule: follow an address that is built somewhere else.

const MAX_DEPTH = 8;
const parsed = new Map<string, ts.SourceFile | null>();

function parseFile(path: string): ts.SourceFile | null {
  if (!parsed.has(path)) {
    parsed.set(
      path,
      existsSync(path)
        ? ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
        : null,
    );
  }
  return parsed.get(path)!;
}

function resolveModule(from: string, spec: string): ts.SourceFile | null {
  const base = spec.startsWith('@/') ? join(SRC_ROOT, spec.slice(2)) : spec.startsWith('.') ? resolve(dirname(from), spec) : null;
  if (!base) return null;
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    const sf = parseFile(candidate);
    if (sf) return sf;
  }
  return null;
}

/** What a name stands for: a value, a function, or a thing this check cannot follow (a parameter, a package). */
type Meaning = { sf: ts.SourceFile; node: ts.Expression | ts.FunctionDeclaration } | 'unknown';

/** Looks the name up from `at` outwards, then through the file's imports and re-exports. */
function lookUp(name: string, at: ts.Node, sf: ts.SourceFile, depth: number): Meaning {
  for (let scope: ts.Node | undefined = at; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((p) => bindsName(p.name, name))) return 'unknown';
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return { sf, node: statement };
      if (!ts.isVariableStatement(statement)) continue;
      for (const d of statement.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === name) return d.initializer ? { sf, node: d.initializer } : 'unknown';
        if (!ts.isIdentifier(d.name) && bindsName(d.name, name)) return 'unknown';
      }
    }
  }
  if (depth <= 0) return 'unknown';
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      const hit = bindings.elements.find((e) => e.name.text === name);
      if (!hit) continue;
      const target = resolveModule(sf.fileName, statement.moduleSpecifier.text);
      return target ? lookUp((hit.propertyName ?? hit.name).text, target, target, depth - 1) : 'unknown';
    }
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.exportClause;
      const hit = clause && ts.isNamedExports(clause) ? clause.elements.find((e) => e.name.text === name) : undefined;
      if (clause && !hit) continue;
      const target = resolveModule(sf.fileName, statement.moduleSpecifier.text);
      const found = target && lookUp(hit ? (hit.propertyName ?? hit.name).text : name, target, target, depth - 1);
      if (found && found !== 'unknown') return found;
    }
  }
  return 'unknown';
}

function bindsName(binding: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(binding)) return binding.text === name;
  return binding.elements.some((e) => ts.isBindingElement(e) && bindsName(e.name, name));
}

/** The expressions a function can return (nested functions left out). */
function returnsOf(fn: ts.FunctionLikeDeclaration): ts.Expression[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out: ts.Expression[] = [];
  const walk = (n: ts.Node): void => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(fn.body, walk);
  return out;
}

const NOT_AN_ADDRESS = new Set(['undefined', 'null']);

/**
 * Can this address carry a fragment? `'unknown'` counts as yes only where the
 * whole address, or a leading or trailing part of it, is out of sight; a value
 * put between two pieces of a path (`/devices/${id}`) is an id, not a fragment.
 */
function canCarryHash(expr: ts.Expression, sf: ts.SourceFile, depth = MAX_DEPTH): boolean {
  if (depth <= 0) return true;
  const again = (e: ts.Expression) => canCarryHash(e, sf, depth - 1);
  if (ts.isStringLiteralLike(expr)) return /#./.test(expr.text) || expr.text === '#';
  if (ts.isTemplateExpression(expr)) {
    if (expr.head.text.includes('#') || expr.templateSpans.some((s) => s.literal.text.includes('#'))) return true;
    // `${path}${hash}`: a piece not set off by `/`, `=` or `?` may bring the fragment.
    return expr.templateSpans.some((span, i) => {
      const before = i === 0 ? expr.head.text : expr.templateSpans[i - 1]!.literal.text;
      return !/[/=?&:-]$/.test(before) && again(span.expression);
    });
  }
  // `entityHref(kind, id)` has a fragment only when its third argument gives one.
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'entityHref') {
    return expr.arguments.length > 2;
  }
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return again(expr.expression);
  }
  if (ts.isConditionalExpression(expr)) return again(expr.whenTrue) || again(expr.whenFalse);
  if (ts.isBinaryExpression(expr)) {
    if (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return again(expr.right);
    return again(expr.left) || again(expr.right);
  }
  if (expr.kind === ts.SyntaxKind.NullKeyword || ts.isNumericLiteral(expr)) return false;
  const name = ts.isIdentifier(expr) ? expr : ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) ? expr.expression : null;
  if (!name) return true; // `entry.href`, `props.hrefFor(x)`: built elsewhere.
  if (NOT_AN_ADDRESS.has(name.text)) return false;
  const meaning = lookUp(name.text, name, sf, depth);
  if (meaning === 'unknown') return true;
  const { node, sf: home } = meaning;
  const fn = ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) ? node : null;
  if (fn) return returnsOf(fn).some((e) => canCarryHash(e, home, depth - 1));
  return canCarryHash(node as ts.Expression, home, depth - 1);
}

/** Is any part of the address out of sight, i.e. a name, a field or a call? */
function isBuiltElsewhere(expr: ts.Expression): boolean {
  if (ts.isStringLiteralLike(expr)) return false;
  if (ts.isTemplateExpression(expr)) return !expr.head.text.includes('#') && !expr.templateSpans.some((s) => s.literal.text.includes('#'));
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) return isBuiltElsewhere(expr.expression);
  if (ts.isConditionalExpression(expr)) return isBuiltElsewhere(expr.whenTrue) || isBuiltElsewhere(expr.whenFalse);
  return true;
}

/** The source of the anchor's `onClick`, with the functions of the same file that it calls. */
function handlerText(el: ts.JsxOpeningLikeElement, sf: ts.SourceFile): string {
  const attr = el.attributes.properties.find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText(sf) === 'onClick');
  if (!attr) return '';
  let text = attr.getText(sf);
  const walk = (n: ts.Node): void => {
    const name = ts.isCallExpression(n) && ts.isIdentifier(n.expression) ? n.expression : ts.isJsxExpression(n) && n.expression && ts.isIdentifier(n.expression) ? n.expression : null;
    const meaning = name && lookUp(name.text, name, sf, 0);
    if (meaning && meaning !== 'unknown') text += meaning.node.getText(meaning.sf);
    ts.forEachChild(n, walk);
  };
  walk(attr);
  return text;
}

function isExempt(src: string, el: ts.Node): boolean {
  // The marker must be the last thing before the element (only whitespace
  // may follow its line), so it can never exempt a neighbouring anchor.
  return /bare-hash-anchor-exempt[^\n]*\s*$/.test(src.slice(0, el.getStart()));
}

export function findViolations(src: string, label = 'sample.tsx', builtHrefAllowed = false): Violation[] {
  const file = relative(SRC_ROOT, resolve(SRC_ROOT, label)).split(sep).join('/');
  const sf = ts.createSourceFile(label, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const violations: Violation[] = [];
  const check = (el: ts.JsxOpeningLikeElement) => {
    if (!ts.isIdentifier(el.tagName) || el.tagName.text !== 'a') return;
    for (const attr of el.attributes.properties) {
      if (!ts.isJsxAttribute(attr) || attr.name.getText(sf) !== 'href' || !attr.initializer) continue;
      const init = attr.initializer;
      const value = ts.isStringLiteral(init)
        ? init
        : ts.isJsxExpression(init) && init.expression
          ? init.expression
          : null;
      const handler = handlerText(el, sf);
      const claimsClick = handler.includes('claimSamePageHashClick') || handler.includes('navigateTo(');
      const stopsClick = /stopPropagation|stopRowClick/.test(handler);
      const has = (name: string) => el.attributes.properties.some((a) => ts.isJsxAttribute(a) && a.name.getText(sf) === name);
      const flagged = value && (
        startsWithHash(value) ||
        (!claimsClick && (
          startsWithHashRoutedPath(value, file) ||
          // The router leaves a new tab and a download alone.
          (!builtHrefAllowed && !stopsClick && !has('target') && !has('download') && isBuiltElsewhere(value) && canCarryHash(value, sf))
        ))
      );
      if (value && flagged && !isExempt(src, el)) {
        const { line } = sf.getLineAndCharacterOfPosition(el.getStart());
        violations.push({ line: line + 1, snippet: attr.getText(sf).replace(/\s+/g, ' ').slice(0, 100) });
      }
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) check(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue;
      out.push(...listSourceFiles(full));
      continue;
    }
    if (!/\.tsx$/.test(entry) || /\.(test|spec)\.tsx$/.test(entry)) continue;
    out.push(full);
  }
  return out;
}

/**
 * Files whose built addresses never lead to the page they stand on, each with
 * the reason. An anchor that can lead there claims the click instead.
 */
const BUILT_HREF_ALLOWLIST: Record<string, string> = {
  'components/account/AccountSubNav.tsx': 'the three account pages, each its own path, no fragment',
  'components/agreements/AgreementsShell.tsx': 'the two agreement pages, each its own path, no fragment',
  'components/ai/AiChatMessages.tsx': 'a documentation link that opens the Help pane and prevents default',
  'components/ai/ChatMentions.tsx': 'the server names record pages (/devices/<id>, /tickets/<id>) without a fragment',
  'components/aiAgents/ImpactEstimateBand.tsx': 'the impact page links to other pages',
  'components/aiAgents/RunDetailPage.tsx': 'a run links to the report it wrote and to other record pages',
  'components/aiOperator/OperatorTaskAccounts.tsx': 'an operator task links to the approvals tab of the AI risk page',
  'components/aiOperator/OperatorTaskDetail.tsx': 'an operator task links to the Approvals page and to its agent in the settings',
  'components/aiOperator/OperatorTaskList.tsx': 'an operator task links to its own page and to its agent in the settings',
  'components/aiOperator/RecipeCard.tsx': 'a recipe links to the page where its capability is set up',
  'components/alerts/AlertsTabStrip.tsx': 'the alert pages, each its own path, no fragment',
  'components/partner/PartnerDashboard.tsx': 'the partner overview links to the Devices and Alerts lists',
  'components/analytics/AnalyticsPage.tsx': 'the numbers link to the Devices and Alerts lists and to Remote, on other pages',
  'components/analytics/ChartWidget.tsx': 'a dashboard chart links to the list it counts, on another page',
  'components/approvals/ApproverAssuranceNotice.tsx': 'the Approvals page links to Settings',
  'components/auth/AccountInactiveScreen.tsx': 'an account address from the server, on another page',
  'components/auth/NotFoundSignInLink.tsx': 'the sign-in page, no fragment',
  'components/auth/VerifyEmailPage.tsx': 'the sign-in page, no fragment',
  'components/automations/AutomationRunHistory.tsx': 'an automation links to the Devices list',
  'components/billing/shared/DocumentWorkspace.tsx': 'a document links back to its list, no fragment',
  'components/configurationPolicies/appliesTo/AssignmentPreview.tsx': 'a policy assignment links to the Devices list',
  'components/configurationPolicies/featureTabs/FeatureTabShell.tsx': 'a policy links to its parent policy, another record',
  'components/configurationPolicies/featureTabs/SecurityAgentsTab.tsx': 'a policy links to Integrations or the software library',
  'components/contracts/ContractsList.tsx': 'the new-contract page',
  'components/contracts/DeviceCoverageNotice.tsx': 'a contract links to the Devices list',
  'components/contracts/contractLinks.tsx': 'a contract line links to the Devices list',
  'components/dashboard/AlertsFeed.tsx': 'the dashboard card links to the alert list it shows the first rows of, on another page',
  'components/dashboard/DashboardMetric.tsx': 'a dashboard number links to the list it counts, on another page',
  'components/dashboard/Sparkline.tsx': 'a point links to the list it counts, on another page',
  'components/dashboard/RecentlyViewedCard.tsx': 'the dashboard links to records',
  'components/devices/DeviceGroupReportUsage.tsx': 'a device group links to reports',
  'components/devices/DeviceGroupsCard.tsx': 'a device record links to the Devices list',
  'components/devices/DeviceGroupsPage.tsx': 'the groups page links to the Devices list',
  'components/devices/DeviceMonitoringTab.tsx': 'a device record links to an alert or a monitor',
  'components/devices/UnconvertedSavedFilters.tsx': 'the groups page links to the Devices list',
  'components/devices/admissions/GroupReviewCounts.tsx': 'the groups page links to the Devices list',
  'components/devices/hardware/SourcesFooter.tsx': 'the documentation site',
  'components/devices/hardware/StorageHealthSection.tsx': 'the documentation site',
  'components/devices/list/DeviceListView.tsx': '"Open in Devices" is drawn only on lists that stand on another page',
  'components/filters/GroupExecutionNotice.tsx': 'a target picker (scripts, flows, policies) links to the Devices list',
  'components/flows/flowRecordHeader.tsx': 'a flow links to the job it was converted from',
  'components/incidents/IncidentSourceFinding.tsx': 'an incident links to its finding on the EDR page',
  'components/layout/Sidebar.tsx': 'the menu pages and the recent records, each its own path, no fragment',
  'components/organizations/board/RollupBand.tsx': 'the organizations board links to Integrations',
  'components/organizations/record/OrgOverviewTab.tsx': 'tabs of the record are HashLinks; the rest leads to Alerts and to Settings',
  'components/organizations/record/OrgTicketsTab.tsx': 'an organization record links to the new-ticket page',
  'components/portal/PortalSidebar.tsx': 'the portal pages, each its own path, no fragment',
  'components/quick/QuickLandingPage.tsx': 'a download',
  'components/scripts/ScriptTestRunner.tsx': 'the script editor links to a device record',
  'components/security/EdrListEmpty.tsx': 'a security list links to Integrations',
  'components/security/SecurityAgentCoverageSetupLink.tsx': 'the coverage page links to Integrations',
  'components/security/SecurityDashboard.tsx': 'the security overview links to the vulnerabilities page',
  'components/settings/AiAgentsPage.tsx': 'the agents page links to reports and runs, on other pages',
  'components/settings/AiUsagePage.tsx': 'the usage page links to partner and organization settings',
  'components/settings/CustomerDomainsCard.tsx': 'partner settings link to an organization\'s settings',
  'components/settings/OrgAiBudgetSettings.tsx': 'organization settings link to partner settings',
  'components/settings/OrgRemoteAccessSettings.tsx': 'organization settings link to a site record',
  'components/settings/SettingsCatalog.tsx': 'the settings start page links to the settings pages',
  'components/settings/UsersPage.tsx': 'the users page links to security settings',
  'components/settings/partnerSettings/InheritanceDrilldown.tsx': 'partner settings link to an organization\'s settings',
  'components/shared/ContactResponsibilitiesCard.tsx': 'a site or device links to its organization\'s record',
  'components/shared/FeatureLock.tsx': 'the plans page, no fragment',
  'components/shared/record/RecordState.tsx': 'a record that did not load links to its list',
  'components/sites/record/SitePoliciesTab.tsx': 'a site record links to the policies list',
  'components/software/BuiltinPackageDetail.tsx': 'the software library links to Integrations',
  'components/software/BuiltinPackagesPanel.tsx': 'the software library links to Integrations',
  'components/tickets/TicketInvoiceAction.tsx': 'a ticket links to the timesheet',
  'components/wisp/WispActivityPanel.tsx': 'the Wisp page links to runs, approvals and records',
  'components/wisp/WispLinkPill.tsx': 'the Wisp page links to records and websites',
  'components/wisp/WispWorkersPanel.tsx': 'the Wisp page links to runs and approvals',
};

describe('guard self-checks (AST analyzer)', () => {
  it('flags a literal href="#tab"', () => {
    expect(findViolations(`const x = <a href="#alerts">A</a>;`)).toHaveLength(1);
  });
  it('flags a template href built from a variable', () => {
    expect(findViolations('const x = <a href={`#${item.hash}`}>A</a>;')).toHaveLength(1);
  });
  it('flags a fallback expression and a concatenation', () => {
    expect(findViolations('const x = <a href={item.href ?? `#${h}`}>A</a>;')).toHaveLength(1);
    expect(findViolations(`const x = <a href={'#' + h}>A</a>;`)).toHaveLength(1);
  });
  it('ignores a bare "#" placeholder, non-hash and non-anchor hrefs, and HashLink', () => {
    expect(findViolations(`const x = <a href="#">A</a>;`)).toHaveLength(0);
    expect(findViolations(`const x = <a href="/devices#alerts">A</a>;`)).toHaveLength(0);
    expect(findViolations('const x = <a href={`/d/${id}#a`}>A</a>;')).toHaveLength(0);
    expect(findViolations(`const x = <HashLink hash="alerts">A</HashLink>;`)).toHaveLength(0);
  });
  it('flags a /approvals#… anchor without claimSamePageHashClick (#12476)', () => {
    expect(findViolations('const x = <a href={`/approvals#proposal-${id}`}>A</a>;')).toHaveLength(1);
    expect(findViolations(`const x = <a href="/approvals#proposal-x">A</a>;`)).toHaveLength(1);
  });
  it('accepts a /approvals#… anchor that claims the click, and ignores other cross-page links', () => {
    const ok = 'const x = <a href={`/approvals#proposal-${id}`} onClick={(e) => { claimSamePageHashClick(e, h); }}>A</a>;';
    expect(findViolations(ok)).toHaveLength(0);
    expect(findViolations(`const x = <a href="/approvals">A</a>;`)).toHaveLength(0);
    expect(findViolations(`const x = <a href="/devices#alerts">A</a>;`)).toHaveLength(0);
  });
  describe('addresses built elsewhere', () => {
    const inSites = 'components/sites/record/Sample.tsx';
    it('flags an address from an imported function, directly or through a constant', () => {
      const imported = `import { siteDevicesTab } from '@/lib/siteLinks';`;
      expect(findViolations(`${imported} const x = (s) => <a href={siteDevicesTab(s)}>A</a>;`, inSites)).toHaveLength(1);
      expect(findViolations(`${imported} const X = ({ s }) => { const href = siteDevicesTab(s); return <a href={href}>A</a>; };`, inSites)).toHaveLength(1);
    });
    it('flags an address from a function of the same file, and one put together with +', () => {
      expect(findViolations('const at = (id) => `/security/scans#group=${id}`; const x = <a href={at(1)}>A</a>;')).toHaveLength(1);
      expect(findViolations(`const h = (id) => '#' + id; const x = <a href={'/tickets' + h(1)}>A</a>;`)).toHaveLength(1);
    });
    it('flags an address it cannot follow: a field, or a function passed in', () => {
      expect(findViolations('const X = ({ entry }) => <a href={entry.href ?? undefined}>A</a>;')).toHaveLength(1);
      expect(findViolations('const X = ({ hrefOf, d }) => <a href={hrefOf(d)}>A</a>;')).toHaveLength(1);
    });
    it('accepts one that claims the click, itself or in a handler of the file', () => {
      expect(findViolations('const X = ({ e }) => <a href={e.href} onClick={(ev) => claimSamePageHashClick(ev)}>A</a>;')).toHaveLength(0);
      expect(findViolations('function go(ev) { claimSamePageHashClick(ev); } const X = ({ e }) => <a href={e.href} onClick={go}>A</a>;')).toHaveLength(0);
    });
    it('ignores what cannot carry a fragment', () => {
      expect(findViolations('const at = (id) => `/devices/${id}`; const x = <a href={at(1)}>A</a>;')).toHaveLength(0);
      expect(findViolations('const X = ({ c }) => <a href={`mailto:${c.email}`}>A</a>;')).toHaveLength(0);
      expect(findViolations('const X = ({ c }) => <a href={c.href} target="_blank">A</a>;')).toHaveLength(0);
    });
    it('flags a written /path#… only in a folder that can stand on that page', () => {
      const src = `const x = <a href="/backup#profiles">A</a>;`;
      expect(findViolations(src, 'components/backup/Sample.tsx')).toHaveLength(1);
      expect(findViolations(src, 'components/configurationPolicies/Sample.tsx')).toHaveLength(0);
    });
  });
  it('a marker exempts only the element directly below it', () => {
    const src = `
      const x = (
        <div>
          {/* bare-hash-anchor-exempt: handled */}
          <a href="#a">A</a>
          <a href="#b">B</a>
        </div>
      );`;
    expect(findViolations(src)).toHaveLength(1);
  });
  it('honors the exempt marker', () => {
    const src = `
      const x = (
        // bare-hash-anchor-exempt: sets location.hash in its own onClick
        <a href="#alerts">A</a>
      );`;
    expect(findViolations(src)).toHaveLength(0);
  });
});

describe('no bare same-page hash anchors (#9951)', () => {
  it('uses HashLink for every same-page href="#…" anchor', () => {
    const offenders: string[] = [];
    for (const file of listSourceFiles(SRC_ROOT)) {
      const name = relative(SRC_ROOT, file).split(sep).join('/');
      for (const v of findViolations(readFileSync(file, 'utf8'), file, name in BUILT_HREF_ALLOWLIST)) {
        offenders.push(`${name}:${v.line}  ${v.snippet}`);
      }
    }
    expect(
      offenders,
      `Same-page hash anchors must use <HashLink hash="…"> (components/shared/HashLink.tsx) so hashchange fires under the Astro client router. ` +
        `A plain <a> whose address is built elsewhere needs onClick={(event) => claimSamePageHashClick(event)} (lib/samePageHashClick.ts), ` +
        `or an entry with a reason in BUILT_HREF_ALLOWLIST when it never leads to its own page.\n` +
        `If the element handles the click itself, add "// bare-hash-anchor-exempt: <reason>" above it.\n` +
        offenders.join('\n'),
    ).toEqual([]);
  }, 30_000);

  it('has no allowlist entry without a reason or without an anchor that needs it', () => {
    const stale = Object.entries(BUILT_HREF_ALLOWLIST).filter(([name, reason]) => {
      const file = join(SRC_ROOT, name);
      return !reason.trim() || !existsSync(file) || findViolations(readFileSync(file, 'utf8'), file).length === 0;
    });
    expect(stale.map(([name]) => name)).toEqual([]);
  }, 30_000);
});
