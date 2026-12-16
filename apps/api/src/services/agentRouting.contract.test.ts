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
 * Remote sessions run on the process that owns the agent's socket. W3 routes
 * the viewer to that process and then empties this list.
 */
const OWNER_LOCAL = new Set([
  'routes/tunnels.ts',
  'routes/terminalWs.ts',
  'routes/desktopWs.ts',
  'routes/tunnelWs.ts',
  'routes/tunnelRelayState.ts',
  'routes/tunnelHttpCore.ts',
  'routes/remote/sessions.ts',
]);

/** Temporary entries; each names the wave that removes it. */
const TEMPORARY_SOCKET_LOCAL = new Map([
  ['services/agentCommandAwait.ts', 'W2d moves the command-result waiter across processes'],
  // W2c's own callers, removed group by group as each moves to agentRouting.
  ['routes/agents/enrollment.ts', 'W2c credential disconnects'],
  ['routes/agents/enrollmentDeployKey.ts', 'W2c credential disconnects'],
  ['routes/devices/core.ts', 'W2c credential disconnects'],
  ['services/deviceReattach/confirm.ts', 'W2c credential disconnects'],
  ['routes/agents/mtls.ts', 'W2c mtls quarantine'],
  ['routes/monitors.ts', 'W2c other callers'],
  ['services/wakeOnLan.ts', 'W2c other callers'],
  ['routes/devPush.ts', 'W2c other callers'],
  ['routes/devices/moveOrg.ts', 'W2c other callers'],
  ['services/unassignedPool/assignParkedDevice.ts', 'W2c other callers'],
]);
const TEMPORARY_AWAIT_RESULT = new Map([
  ['services/agentCommandAwait.ts', 'defines it; W2d replaces it'],
  ['routes/devices/sessions.ts', 'W2d migrates the session-list await'],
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

  it('no file outside the allowlist references a socket-local agent function', () => {
    const offenders = files
      .filter((f) => !ALLOWLIST.has(f.path) && !OWNER_LOCAL.has(f.path) && !TEMPORARY_SOCKET_LOCAL.has(f.path))
      .flatMap((f) => findReferences(f.source, f.path, SOCKET_LOCAL).map((r) => `${f.path}:${r.line} ${r.name}`));
    expect(offenders, 'route through services/agentRouting.ts (dispatch, isOnline, disconnect, disconnectWhere, disconnectGeneration)')
      .toEqual([]);
  });

  it('no file outside the allowlist uses the in-memory command-result await', () => {
    const offenders = files
      .filter((f) => !ALLOWLIST.has(f.path) && !OWNER_LOCAL.has(f.path) && !TEMPORARY_AWAIT_RESULT.has(f.path))
      .flatMap((f) => findReferences(f.source, f.path, AWAIT_RESULT).map((r) => `${f.path}:${r.line} ${r.name}`));
    expect(offenders, 'sendCommandToAgentAwaitResult waits in this process only; it reports an agent on another process offline')
      .toEqual([]);
  });

  it('every listed file exists', () => {
    const listed = [...ALLOWLIST, ...OWNER_LOCAL, ...TEMPORARY_SOCKET_LOCAL.keys(), ...TEMPORARY_AWAIT_RESULT.keys()];
    expect(listed.filter((path) => !existsSync(join(SRC, path)))).toEqual([]);
  });

  it('the owner-local and temporary lists hold only files that still need their entry', () => {
    const byPath = new Map(files.map((f) => [f.path, f.source]));
    const stale = [
      ...[...OWNER_LOCAL].filter((path) =>
        findReferences(byPath.get(path) ?? '', path, new Set([...SOCKET_LOCAL, ...AWAIT_RESULT])).length === 0),
      ...[...TEMPORARY_SOCKET_LOCAL.keys()].filter((path) =>
        findReferences(byPath.get(path) ?? '', path, SOCKET_LOCAL).length === 0),
      ...[...TEMPORARY_AWAIT_RESULT.keys()].filter((path) =>
        findReferences(byPath.get(path) ?? '', path, AWAIT_RESULT).length === 0),
    ];
    expect(stale, 'remove the entry: the file no longer references a socket-local function').toEqual([]);
  });
});
