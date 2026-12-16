// apps/api/src/services/agentRouting.contract.test.ts
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * #13656 W2c: every agent send, online check and disconnect outside the socket
 * owner's own code goes through services/agentRouting.ts.
 *
 * The socket-local functions of routes/agentWs.ts act on THIS process's socket
 * map only. With more than one API process (or in a worker-role process, which
 * holds no sockets at all) a direct call reports an agent on another process
 * offline, or closes nothing. This test scans every non-test file of
 * apps/api/src and fails on any reference to one of them, outside the files
 * that implement routing. It replaces jobs/agentDispatchBoundary.contract.test.ts
 * (#4084), which scanned jobs/** only, and keeps what that test forbade.
 *
 * A reference is any use of the name, not only a call: an import, a call, a
 * re-export, a property read off a dynamic import, a function passed as a
 * value (`send: sendDesktopIceCandidateToAgent`), or a string element access
 * (`mod['disconnectAgent']`). Comments and type-only imports are not
 * references.
 */
const SRC = fileURLToPath(new URL('..', import.meta.url));

const SOCKET_LOCAL = new Set([
  'sendCommandToAgent',
  'sendCommandToAgentOnce',
  'sendDesktopIceCandidateToAgent',
  'isAgentConnected',
  'getConnectedAgentIds',
  'disconnectAgent',
  'disconnectAgentConnection',
  'broadcastToAgents',
  'disconnectAgentCredentialGeneration',
  'publishAgentCredentialRevocation',
]);

/** The in-memory command-result waiter (services/agentCommandAwait.ts): process-local until W2d. */
const AWAIT_RESULT = new Set(['sendCommandToAgentAwaitResult']);

/** The socket owner and the routing layer built over it. */
const ALLOWLIST = new Set([
  'routes/agentWs.ts',
  'jobs/agentCommandRelayWorker.ts',
  'services/agentCommandRelay.ts',
  'services/agentCommandRelayEvict.ts',
  'services/agentRouting.ts',
]);

/**
 * Exempt references, by file and by name: a file may reference only the names
 * listed for it. Each entry names the wave that removes it.
 *
 * Remote sessions (owner-local) run on the process that owns the agent's
 * socket; W3 routes the viewer to that process and then removes them.
 */
const W3 = 'W3: remote sessions run on the socket owner';
const W2D = 'W2d: command-result waiters across processes';
const EXEMPT = new Map<string, { names: ReadonlySet<string>; why: string }>([
  ['routes/tunnels.ts', { names: new Set(['isAgentConnected', 'sendCommandToAgent']), why: W3 }],
  ['routes/terminalWs.ts', { names: new Set(['isAgentConnected', 'sendCommandToAgent']), why: W3 }],
  ['routes/desktopWs.ts', { names: new Set(['isAgentConnected', 'sendCommandToAgent', 'sendDesktopIceCandidateToAgent']), why: W3 }],
  ['routes/tunnelWs.ts', { names: new Set(['isAgentConnected', 'sendCommandToAgent']), why: W3 }],
  ['routes/tunnelRelayState.ts', { names: new Set(['isAgentConnected']), why: W3 }],
  ['routes/tunnelHttpCore.ts', { names: new Set(['isAgentConnected', 'sendCommandToAgentAwaitResult']), why: W3 }],
  ['routes/remote/sessions.ts', { names: new Set(['sendCommandToAgent', 'sendDesktopIceCandidateToAgent']), why: W3 }],
  ['services/agentCommandAwait.ts', { names: new Set(['sendCommandToAgent', 'sendCommandToAgentAwaitResult']), why: W2D }],
  ['routes/devices/sessions.ts', { names: new Set(['sendCommandToAgentAwaitResult']), why: W2D }],
]);

interface Reference {
  name: string;
  line: number;
}

function isTypeOnlySpecifier(node: ts.Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isImportSpecifier(parent)) {
    return parent.isTypeOnly || Boolean(parent.parent?.parent?.isTypeOnly);
  }
  if (ts.isExportSpecifier(parent)) {
    return parent.isTypeOnly || Boolean(parent.parent?.parent?.isTypeOnly);
  }
  if (ts.isImportClause(parent)) return parent.isTypeOnly;
  return false;
}

/** A name in a type position (`typeof x`, `typeof import('…').x`) is not a runtime reference. */
function insideTypeNode(node: ts.Node): boolean {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isTypeNode(cur)) return true;
    if (ts.isStatement(cur)) return false;
  }
  return false;
}

/** Every runtime reference to one of `names` in `source`. */
function findReferences(source: string, fileName: string, names: ReadonlySet<string>): Reference[] {
  const ast = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: Reference[] = [];
  const record = (name: string, node: ts.Node) => {
    found.push({ name, line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1 });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && names.has(node.text)) {
      if (!isTypeOnlySpecifier(node) && !insideTypeNode(node)) record(node.text, node);
    } else if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      && names.has(node.text)
      && node.parent && ts.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node
    ) {
      record(node.text, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return found;
}

function productionSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue;
      out.push(...productionSources(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

const rel = (full: string) => relative(SRC, full).split('\\').join('/');
const files = productionSources(SRC).map((full) => ({ path: rel(full), source: readFileSync(full, 'utf8') }));
/** First-party extensions compiled into the API image (ee/<name>/src). */
const EE = fileURLToPath(new URL('../../../../ee', import.meta.url));
const eeFiles = readdirSync(EE)
  .filter((name) => existsSync(join(EE, name, 'src')))
  .flatMap((name) => productionSources(join(EE, name, 'src')))
  .map((full) => ({ path: `ee/${relative(EE, full).split('\\').join('/')}`, source: readFileSync(full, 'utf8') }));

describe('findReferences (the scanner itself)', () => {
  it('a synthetic offender importing sendCommandToAgent outside the allowlist fails', () => {
    const offender = `
      import { sendCommandToAgent } from '../routes/agentWs';
      export function poke(id: string) { return sendCommandToAgent(id, { id: 'x', type: 'ping', payload: {} }); }
    `;
    expect(findReferences(offender, 'services/offender.ts', SOCKET_LOCAL).map((r) => r.name))
      .toEqual(['sendCommandToAgent', 'sendCommandToAgent']);
  });

  it('a reference (not a call) to a socket-local function fails', () => {
    const passedByReference = `
      import * as ws from '../routes/agentWs';
      const relay = { send: ws.sendDesktopIceCandidateToAgent };
      export const viaElement = (m: Record<string, unknown>) => m['disconnectAgent'];
      export async function lazy() { const { isAgentConnected } = await import('../routes/agentWs'); return isAgentConnected; }
      export { broadcastToAgents } from '../routes/agentWs';
    `;
    expect(findReferences(passedByReference, 'services/offender.ts', SOCKET_LOCAL).map((r) => r.name).sort())
      .toEqual(['broadcastToAgents', 'disconnectAgent', 'isAgentConnected', 'isAgentConnected', 'sendDesktopIceCandidateToAgent']);
  });

  it('comments, type-only imports and type queries are not references', () => {
    const benign = `
      // sendCommandToAgent writes to the local socket
      /* isAgentConnected reads the local map */
      import type { disconnectAgent } from '../routes/agentWs';
      import { type broadcastToAgents, routeOnly } from '../routes/agentWs';
      type Send = typeof import('../routes/agentWs').sendCommandToAgent;
      type Check = typeof isAgentConnected;
      const label = 'sendCommandToAgent';
    `;
    expect(findReferences(benign, 'services/benign.ts', SOCKET_LOCAL)).toEqual([]);
  });
});

describe('agent socket calls go through services/agentRouting.ts (#13656 W2c)', () => {
  it('scans every non-test file of apps/api/src', () => {
    expect(files.length).toBeGreaterThan(500);
    expect(files.some((f) => f.path.startsWith('jobs/'))).toBe(true);
    expect(files.some((f) => f.path.includes('__tests__/'))).toBe(false);
  });

  it('also scans the first-party extensions, and apps/api/src has no .tsx a .ts scan would miss', () => {
    expect(eeFiles.length).toBeGreaterThan(0);
    const tsx = (dir: string): string[] => readdirSync(dir).flatMap((entry) => {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) return entry === 'node_modules' ? [] : tsx(full);
      return entry.endsWith('.tsx') ? [rel(full)] : [];
    });
    expect(tsx(SRC)).toEqual([]);
  });

  it('no file outside the allowlist references a socket-local agent function or the in-memory await', () => {
    const names = new Set([...SOCKET_LOCAL, ...AWAIT_RESULT]);
    const offenders = [...files, ...eeFiles]
      .filter((f) => !ALLOWLIST.has(f.path))
      .flatMap((f) => findReferences(f.source, f.path, names)
        .filter((r) => !EXEMPT.get(f.path)?.names.has(r.name))
        .map((r) => `${f.path}:${r.line} ${r.name}`));
    expect(offenders, 'route through services/agentRouting.ts (dispatch, isOnline, disconnect, disconnectWhere, '
      + 'disconnectGeneration); sendCommandToAgentAwaitResult waits in this process only').toEqual([]);
  });

  it('every listed file exists', () => {
    const listed = [...ALLOWLIST, ...EXEMPT.keys()];
    expect(listed.filter((path) => !existsSync(join(SRC, path)))).toEqual([]);
  });

  it('every exempt name is still referenced by its file (remove the entry once it is not)', () => {
    const byPath = new Map(files.map((f) => [f.path, f.source]));
    const stale = [...EXEMPT].flatMap(([path, { names }]) => {
      const used = new Set(findReferences(byPath.get(path) ?? '', path, names).map((r) => r.name));
      return [...names].filter((name) => !used.has(name)).map((name) => `${path} ${name}`);
    });
    expect(stale).toEqual([]);
  });
});
