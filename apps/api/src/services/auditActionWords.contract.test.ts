import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import enAdmin from '../../../web/src/locales/en/admin.json';
import { auditActionByRule, type AuditActionWords } from '../../../web/src/lib/auditActionRule';

/**
 * Every action that the API writes into the audit log has words in the
 * language files. A part without a name there stays English in every language
 * (`apps/web/src/lib/auditActionRule.ts`), and nobody sees it in an English browser.
 *
 * When this fails for a new action, add what the message names, in all eight
 * languages of `admin.json`: a part to `audit.actionWords.parts` (singular), or
 * the whole action to `audit.actions` when it is one word or reads badly.
 *
 * It stands here and not in `apps/web`, because the web tests do not run for a
 * change of the API alone.
 *
 * It reads the actions that stand in the source as text, also in constants
 * named `…AUDIT…` or `…_ACTION(S)`. It does not see one that is put together
 * while the API runs (`ticket.bulk_${action}`, the catch-all `api.<method>.…`).
 */
const REPO = resolve(__dirname, '../../../..');
const API = join(REPO, 'apps/api/src');
/** The extensions are compiled into the API and write into the same log. */
const SOURCES = [API, ...readdirSync(join(REPO, 'ee')).map((name) => join(REPO, 'ee', name, 'src')).filter((dir) => existsSync(dir))];
const { actions, actionWords, resourceTypes } = enAdmin.audit;

const MARK = '\u0001';
const marked = (labels: Record<string, string>) => Object.fromEntries(Object.keys(labels).map((key) => [key, MARK + key]));
const WORDS: AuditActionWords = {
  template: '{subject}: {done}', done: marked(actionWords.done), parts: marked(actionWords.parts), resourceTypes: marked(resourceTypes),
};
/** The names and acronyms of the rule are the same in every language. */
const SAME_EVERYWHERE = /^(?:Gmail|Google|HTTP\/SSE|Huntress|Hyper-V|Microsoft 365|SQL Server|OAuth|Pax8|SentinelOne|TD SYNNEX SFTP|UniFi|Wake-on-LAN|Wisp|[A-Z]{2,5})$/;
/** Named by the command or the tool, with texts of their own. */
const NAMED_BY_TOOL = /^(?:ai\.tool|mcp\.tool|agent\.command)\./;

/** The parts of an action that no language file has a word for. */
function englishParts(action: string): string[] {
  if (Object.hasOwn(actions, action) || NAMED_BY_TOOL.test(action)) return [];
  const text = auditActionByRule(action, WORDS);
  if (text === null) return [action];
  return text.replace(/ \((.*)\)$/, ' › $1').split(/ › |: /).filter((part) => !part.startsWith(MARK) && !SAME_EVERYWHERE.test(part));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === '__tests__' ? [] : sourceFiles(path);
    return /\.ts$/.test(path) && !/\.test\.ts$|\.d\.ts$|estKit|ixture/.test(path) ? [path] : [];
  });
}

const CODE = /^[a-z][\w-]*(?:\.[\w-]+)+$/;

/** The actions in one file: of an audit entry, of a call that writes one, and in the constants that hold one. */
function actionsIn(file: ts.SourceFile): string[] {
  const found: string[] = [];
  const textsOf = (node: ts.Expression): string[] => {
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isConditionalExpression(node)) return [...textsOf(node.whenTrue), ...textsOf(node.whenFalse)];
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return textsOf(node.expression);
    return [];
  };
  const codes = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) { if (CODE.test(node.text)) found.push(node.text); }
    else if (ts.isPropertyAssignment(node)) codes(node.initializer);
    else if (!ts.isCallExpression(node)) ts.forEachChild(node, codes);
  };
  const inAuditCall = (node: ts.Node): boolean => {
    for (let at: ts.Node | undefined = node.parent, up = 0; at && up < 4; at = at.parent, up += 1) {
      if (ts.isCallExpression(at) && /audit/i.test(at.expression.getText(file))) return true;
    }
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && /AUDIT|_ACTIONS?$/.test(node.name.getText(file))) codes(node.initializer);
    if (ts.isCallExpression(node) && /audit/i.test(node.expression.getText(file))) {
      for (const argument of node.arguments) textsOf(argument).filter((text) => CODE.test(text)).forEach((text) => found.push(text));
    }
    if (ts.isObjectLiteralExpression(node)) {
      const hasType = node.properties.some((property) => property.name?.getText(file) === 'resourceType');
      for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property) || !/^action$|auditAction$/i.test(property.name.getText(file))) continue;
        // Without a sign that this is an entry, one word can be anything.
        const entry = hasType || inAuditCall(node);
        found.push(...textsOf(property.initializer).filter((text) => entry || CODE.test(text)));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

describe('the words of the audit log', () => {
  const written = new Map<string, string>();

  beforeAll(() => {
    for (const path of SOURCES.flatMap(sourceFiles)) {
      const text = readFileSync(path, 'utf8');
      if (!text.includes('udit') && !text.includes('UDIT')) continue;
      for (const action of actionsIn(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true))) {
        if (!written.has(action)) written.set(action, relative(REPO, path));
      }
    }
    // `mcp.<method>`, with a dot for each slash.
    for (const [, method] of readFileSync(join(API, 'routes/mcpServer.ts'), 'utf8').matchAll(/case '([a-z]+(?:\/[a-z]+)+)':/g)) {
      written.set(`mcp.${method!.replaceAll('/', '.')}`, 'apps/api/src/routes/mcpServer.ts');
    }
  }, 120_000);

  it('reads the actions from the source of the API', () => {
    expect(written.size).toBeGreaterThan(1000);
    expect([...written.keys()]).toEqual(expect.arrayContaining(['ticket.merge.source', 'organization.portal_preview.view', 'device_command.claim_cancelled', 'mcp.prompts.get']));
  });

  it('names a part without a word', () => {
    expect(englishParts('device.flux_capacitor.updated')).toEqual(['Flux capacitor']);
    expect(englishParts('flux')).toEqual(['flux']);
    expect(englishParts('contact.created')).toEqual([]);
  });

  it('has a word for every part of every action, or it stays English in every language', () => {
    const missing = [...written].flatMap(([action, file]) => {
      const parts = englishParts(action);
      return parts.length > 0 ? [`${action} (${file}): ${parts.join(', ')}`] : [];
    });
    expect(missing.sort()).toEqual([]);
  });
});
