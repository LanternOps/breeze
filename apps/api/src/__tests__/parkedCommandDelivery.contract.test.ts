/**
 * CONTRACT TEST — command delivery to devices parked in a holding org.
 *
 * A device in its partner's holding org (`organizations.type =
 * 'unassigned_pool'`) receives lifecycle removal and nothing else. That rule
 * is enforced at several layers (enqueue chokepoints, raw inserts, both claim
 * paths, the socket primitive), and this test is the forcing function that
 * keeps a NEW call site from skipping them: it scans the source for every way
 * a command reaches a device and requires each file to be classified.
 *
 * Scanned call-site patterns (comments stripped first):
 *   - `insert(deviceCommands)` and raw `INSERT INTO device_commands`
 *   - `insertQueuedCommandInTransaction(`
 *   - `sendCommandToAgent(`, `sendCommandToAgentAwaitResult(`,
 *     `dispatchCommandToAgent(`
 *
 * Kinds, and what each one must prove about its file:
 *   - eligibility  — calls the delivery-eligibility helper
 *                    (`assertCommandDeliverable`, `isParkedDevice`, or
 *                    `isParkedDeliverableCommandType` next to its own org read).
 *   - lifecycle    — sends/inserts only removal or session-teardown types; every
 *                    `type: '…'` literal and `type: CommandTypes.X` constant in
 *                    the file must be in the entry's list, and the list inside
 *                    LIFECYCLE_TYPES.
 *   - chokepoint   — writes only through `insertQueuedCommandInTransaction`
 *                    (which refuses parked devices) and pushes only rows it
 *                    claimed with `claimPendingCommandForDelivery` (which
 *                    cancels them); no raw insert in the file.
 *   - remote_gated — remote-session surfaces behind the remote-access gate;
 *                    rowless pushes over the agent socket.
 *   - socket_only  — rowless pushes over the agent socket and nothing else. A
 *                    parked device never holds that socket (see the guard
 *                    assertions below), and the primitive refuses anyway.
 *   - primitive    — the definitions (and the relay leg) themselves.
 *
 * An unclassified hit fails; a stale entry (no hit left) fails.
 *
 * Plain unit test — reads the source tree only. The behavioural proof lives
 * in integration/parkedCommandDelivery.integration.test.ts and the co-located
 * unit suites of each file.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync, existsSync } from 'fs';
import { join, relative, resolve } from 'path';
import { CommandTypes } from '../services/commandTypes';
import { REMOVAL_AND_TEARDOWN_COMMAND_TYPES } from '../services/tenantWorkEligibility';

const SRC = resolve(__dirname, '..');
const EE = resolve(__dirname, '../../../../ee');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name === 'dist') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** Drop block comments and whole-line `//` comments; keep code and strings. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

const SOURCE = [
  ...walk(SRC).map((f) => ({ file: relative(SRC, f).replace(/\\/g, '/'), full: f })),
  ...(existsSync(EE) ? walk(EE).map((f) => ({ file: `ee/${relative(EE, f).replace(/\\/g, '/')}`, full: f })) : []),
].map(({ file, full }) => {
  const raw = readFileSync(full, 'utf8');
  return { file, raw, code: stripComments(raw) };
});

/**
 * The names the device_commands table goes by in one file: the schema export,
 * and any local alias of it (`deviceCommands as x`, `const x = deviceCommands`).
 */
function commandTableNames(code: string): string[] {
  const names = new Set(['deviceCommands', 'schema.deviceCommands']);
  for (const m of code.matchAll(/\bdeviceCommands\s+as\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]!);
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:schema\.)?deviceCommands\b/g)) names.add(m[1]!);
  return [...names];
}
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** device_commands as raw SQL names it: bare, schema-qualified, quoted. */
const SQL_COMMAND_TABLE = String.raw`(?:"?public"?\.)?"?device_commands"?`;

/**
 * Every direct insert into device_commands in `code`: the query builder
 * (`insert(deviceCommands)`, an alias, a trailing comma) and raw SQL
 * (`INSERT INTO device_commands`, `INSERT INTO ${deviceCommands}`).
 */
function rawInsertSites(code: string): number {
  const table = commandTableNames(code).map(escapeRegExp).join('|');
  const patterns = [
    new RegExp(String.raw`\binsert\(\s*(?:${table})\s*,?\s*\)`, 'g'),
    new RegExp(String.raw`INSERT\s+INTO\s+(?:${SQL_COMMAND_TABLE}|\$\{\s*(?:${table})\s*\})`, 'gi'),
  ];
  return patterns.reduce((count, pattern) => count + [...code.matchAll(pattern)].length, 0);
}

/**
 * Every update that sets a device_commands row back to `pending`: the query
 * builder (`update(deviceCommands)` with `status: 'pending'` before its
 * `.where(`) and raw SQL (`UPDATE device_commands ... SET ... status = 'pending'`
 * before its WHERE).
 */
function rependingSites(code: string): number {
  const table = commandTableNames(code).map(escapeRegExp).join('|');
  let count = 0;
  for (const m of code.matchAll(new RegExp(String.raw`\bupdate\(\s*(?:${table})\s*,?\s*\)`, 'g'))) {
    const rest = code.slice(m.index! + m[0].length);
    const end = rest.search(/\.where\(|\.returning\(|;/);
    if (/\bstatus\s*:\s*['"`]pending['"`]/.test(end < 0 ? rest : rest.slice(0, end))) count++;
  }
  const rawUpdate = new RegExp(
    String.raw`UPDATE\s+(?:${SQL_COMMAND_TABLE}|\$\{\s*(?:${table})\s*\})(?:\s+(?:AS\s+)?\w+)?\s+SET\b(?:(?!\bWHERE\b)[\s\S])*?\bstatus\}?\s*=\s*'pending'`,
    'gi',
  );
  count += [...code.matchAll(rawUpdate)].length;
  return count;
}

// `writeCommandToLocalSocket` is the socket write `sendCommandToAgent` wraps;
// `sendIfConnected` is the routing send (#13656 W2b).
const CALL_PATTERNS = [
  /\binsertQueuedCommandInTransaction\(/,
  /\bsendCommandToAgent\(/,
  /\bwriteCommandToLocalSocket\(/,
  /\bsendCommandToAgentAwaitResult\(/,
  /\bdispatchCommandToAgent\(/,
  /\bsendIfConnected\(/,
];
const SEND_PATTERNS = [
  /\bsendCommandToAgent\(/,
  /\bwriteCommandToLocalSocket\(/,
  /\bsendCommandToAgentAwaitResult\(/,
  /\bdispatchCommandToAgent\(/,
  /\bsendIfConnected\(/,
];

// `partitionClaimable` is the claim's own check, which cancels a parked device's work.
const ELIGIBILITY_MARKERS = ['assertCommandDeliverable(', 'isParkedDevice(', 'isParkedDeliverableCommandType(', 'partitionClaimable('];

/** Removal, or teardown of a session a parked device can never have. */
const LIFECYCLE_TYPES = [
  'self_uninstall',
  'desktop_stream_stop',
  'tunnel_close',
  'terminal_stop',
  'support_end',
] as const;

type Classification =
  | { kind: 'eligibility'; reason: string }
  | { kind: 'lifecycle'; reason: string; types: readonly (typeof LIFECYCLE_TYPES)[number][] }
  | { kind: 'chokepoint'; reason: string }
  | { kind: 'remote_gated'; reason: string }
  | { kind: 'socket_only'; reason: string }
  | { kind: 'primitive'; reason: string; defines: RegExp };

const SOCKET_ONLY_REASON =
  'Rowless push over the live agent socket; a parked device is never admitted to that socket';
const REMOTE_REASON =
  'Remote-session surface behind the remote-access gate; rowless pushes over the agent socket only';

/** file (relative to apps/api/src, or `ee/...`) -> classification. */
const CLASSIFICATION: Record<string, Classification> = {
  // --- eligibility: the file calls the delivery-eligibility helper ---------
  'services/commandQueue.ts': {
    kind: 'eligibility',
    reason: 'queueCommand asserts before its insert; the executeCommand precheck refuses before its insert',
  },
  'services/commandQueueInsert.ts': {
    kind: 'eligibility',
    reason: 'The transactional insert chokepoint asserts on the caller transaction before the insert',
  },
  'services/dispatchDeviceCommand.ts': {
    kind: 'eligibility',
    reason: 'The enqueue seam answers device_pending_assignment before trust and persistence',
  },
  'services/scriptDispatch.ts': {
    kind: 'eligibility',
    reason: 'Script dispatch refuses before any execution row is written or secret sealed',
  },
  'services/commandReconcile.ts': {
    kind: 'eligibility',
    reason: 'A re-send (#14621) asks the claim-time eligibility again (partitionClaimable), then goes out on one open agent socket only',
  },
  'services/peripheralPolicyState.ts': {
    kind: 'eligibility',
    reason: 'Peripheral reconciliation treats a parked device as incompatible and writes nothing',
  },
  'services/wakeOnLan.ts': {
    kind: 'eligibility',
    reason: 'Wake-on-LAN refuses a parked target and a parked relay before the relay row is written',
  },
  'jobs/pamActuationWorker.ts': {
    kind: 'eligibility',
    reason: 'The dispatch read joins the device org type; a parked device fails the actuation before the raw insert',
  },
  'services/pamRequestNotify.ts': {
    kind: 'chokepoint',
    reason: 'insertQueuedCommandInTransaction checks parked-device delivery on a savepoint of the deciding transaction; a refusal is swallowed so the deny/expiry still commits with no command (#8928)',
  },
  'routes/devices/pamReconciliation.ts': {
    kind: 'chokepoint',
    reason: 'insertQueuedCommandInTransaction checks parked-device delivery on the held transaction and the route returns its typed 409 refusal',
  },
  'routes/devices/actuateElevation.ts': {
    kind: 'eligibility',
    reason: 'Asserted first in the actuation transaction, before the approval flip and the insert',
  },
  'routes/mobile.ts': {
    kind: 'eligibility',
    reason: 'Mobile device actions assert before the raw insert (409 DEVICE_PENDING_ASSIGNMENT)',
  },
  'routes/agents/helpers.ts': {
    kind: 'eligibility',
    reason: 'Threshold filesystem scans and the continuation fallback skip a parked device before inserting',
  },
  'jobs/backupWorker.ts': {
    kind: 'eligibility',
    reason: 'Dispatch refuses a parked device at precheck and before every send; the post-send backup_stop persists only through the gated insert',
  },
  'routes/devPush.ts': {
    kind: 'eligibility',
    reason: 'Dev push refuses a parked target before staging; the agent-token download re-checks the org',
  },

  // --- lifecycle: removal or teardown types only ---------------------------
  'services/deviceUninstallDrain.ts': {
    kind: 'lifecycle',
    reason: 'Device removal drain queues self_uninstall, the one type a parked device receives',
    types: ['self_uninstall'],
  },
  'services/tenantOffboarding.ts': {
    kind: 'lifecycle',
    reason: 'Tenant offboarding drain queues self_uninstall, the one type a parked device receives',
    types: ['self_uninstall'],
  },
  'routes/admin/abuse.ts': {
    kind: 'lifecycle',
    reason: 'Abuse suspension queues self_uninstall, the one type a parked device receives',
    types: ['self_uninstall'],
  },
  'services/desktopSessionStop.ts': {
    kind: 'lifecycle',
    reason: 'Desktop stream stop tears down a session a parked device cannot have; the parked claim cancels any such row (not on the removal allowlist)',
    types: ['desktop_stream_stop'],
  },
  'services/remoteSessionTeardown.ts': {
    kind: 'lifecycle',
    reason: 'Remote-session teardown stops tunnels/terminals/desktops; carries no operator content',
    types: ['tunnel_close', 'terminal_stop'],
  },
  'routes/tunnelRelayState.ts': {
    kind: 'lifecycle',
    reason: 'Ends a tunnel no viewer attached to; sends only tunnel_close',
    types: ['tunnel_close'],
  },
  'services/agentStopDelivery.ts': {
    kind: 'lifecycle',
    reason: 'Delivers the stop of a terminal or tunnel that has ended to the agent, wherever it is connected; its command type admits nothing else',
    types: ['terminal_stop', 'tunnel_close'],
  },
  'services/quickSupportEnd.ts': {
    kind: 'lifecycle',
    reason: 'Quick Support end tears down a support session; carries no operator content',
    types: ['support_end'],
  },

  // --- chokepoint: writes via the gated insert, pushes only claimed rows ---
  'services/aiDispatch.ts': {
    kind: 'chokepoint',
    reason: 'AI-origin commands persist only through insertQueuedCommandInTransaction',
  },
  'services/agentRollback.ts': {
    kind: 'chokepoint',
    reason: 'Rollback directives persist only through insertQueuedCommandInTransaction',
  },
  'services/scriptCancellation.ts': {
    kind: 'chokepoint',
    reason: 'Cancel rows persist through the gated insert and are pushed only after the single-row claim',
  },
  'services/topology/diagnosticDispatch.ts': {
    kind: 'chokepoint',
    reason: 'Diagnostic and cancel rows persist only through insertQueuedCommandInTransaction',
  },
  'services/topology/telemetryArms.ts': {
    kind: 'chokepoint',
    reason: 'Interface-poll rows persist only through insertQueuedCommandInTransaction',
  },
  'services/topology/diagnosticDelivery.ts': {
    kind: 'chokepoint',
    reason: 'Pushes a diagnostic row only after claimPendingCommandForDelivery claimed it',
  },
  'services/callerVerification/deliverers/workstation.ts': {
    kind: 'chokepoint',
    reason: 'caller_verify rows persist only through insertQueuedCommandInTransaction (parked refused as not-found); the post-commit dispatchCommandToAgent push sends only a row claimPendingCommandForDelivery claimed',
  },

  // --- remote_gated ---------------------------------------------------------
  'routes/terminalWs.ts': { kind: 'remote_gated', reason: REMOTE_REASON },
  'routes/desktopWs.ts': { kind: 'remote_gated', reason: REMOTE_REASON },
  'routes/tunnelWs.ts': { kind: 'remote_gated', reason: REMOTE_REASON },
  'routes/tunnels.ts': { kind: 'remote_gated', reason: REMOTE_REASON },
  'routes/tunnelHttpCore.ts': { kind: 'remote_gated', reason: REMOTE_REASON },
  'routes/remote/sessions.ts': { kind: 'remote_gated', reason: REMOTE_REASON },
  // #11931: the operator End shared by POST /remote/sessions/:id/end and the
  // viewer-token POST /desktop-ws/:id/viewer/end. The remote-access gate lives
  // in those two callers; this file only pushes the rowless stop_desktop.
  'services/remoteSessionOperatorEnd.ts': {
    kind: 'socket_only',
    reason: 'Rowless stop_desktop push (agent socket or relay) for a session its remote-access-gated caller already ended',
  },

  // --- socket_only: rowless probes over the live socket ---------------------
  'jobs/discoveryWorker.ts': { kind: 'socket_only', reason: SOCKET_ONLY_REASON },
  'jobs/monitorWorker.ts': { kind: 'socket_only', reason: SOCKET_ONLY_REASON },
  'jobs/snmpWorker.ts': { kind: 'socket_only', reason: SOCKET_ONLY_REASON },
  'services/assetProbeRun.ts': { kind: 'socket_only', reason: SOCKET_ONLY_REASON },
  'routes/monitors.ts': { kind: 'socket_only', reason: SOCKET_ONLY_REASON },
  'routes/devices/sessions.ts': { kind: 'socket_only', reason: SOCKET_ONLY_REASON },

  // --- primitive -------------------------------------------------------------
  'routes/agentWs.ts': {
    kind: 'primitive',
    reason: 'Defines the socket send primitive, which refuses a parked connection itself',
    defines: /export function sendCommandToAgent\(/,
  },
  'services/agentCommandAwait.ts': {
    kind: 'primitive',
    reason: 'Defines the await-result wrapper, which sends through sendCommandToAgent',
    defines: /export function sendCommandToAgentAwaitResult\(/,
  },
  'services/agentCommandRelay.ts': {
    kind: 'primitive',
    reason: 'Defines the cross-process facade; both legs end in sendCommandToAgent',
    defines: /export async function dispatchCommandToAgent\(/,
  },
  'services/agentRouting.ts': {
    kind: 'primitive',
    reason: 'The routing module (#13656 W2c): its dispatch is the relay facade dispatchCommandToAgent, or with one API process sendCommandToAgent through the socket map registration',
    defines: /export async function dispatch\(/,
  },
  'services/localAgentSockets.ts': {
    kind: 'primitive',
    reason: 'Types the socket map registration; the function behind it is the one routes/agentWs.ts defines',
    defines: /export interface LocalAgentSockets\b/,
  },
  'jobs/agentCommandRelayWorker.ts': {
    kind: 'primitive',
    reason: 'The relay leg: opens the sealed envelope and hands it to the socket write (writeCommandToLocalSocket) on the socket owner',
    defines: /openRelayCommand\(/,
  },
};

const hits = SOURCE.filter((s) => rawInsertSites(s.code) > 0 || CALL_PATTERNS.some((p) => p.test(s.code)));
const byFile = new Map(SOURCE.map((s) => [s.file, s]));

describe('command delivery call sites are classified for parked devices', () => {
  it('every call site is classified', () => {
    const unclassified = hits.map((h) => h.file).filter((f) => !(f in CLASSIFICATION)).sort();
    expect(unclassified).toEqual([]);
  });

  it('no classification entry is stale', () => {
    const hitFiles = new Set(hits.map((h) => h.file));
    const stale = Object.keys(CLASSIFICATION).filter((f) => !hitFiles.has(f)).sort();
    expect(stale).toEqual([]);
  });

  it.each(Object.entries(CLASSIFICATION))('%s satisfies its classification', (file, entry) => {
    const source = byFile.get(file);
    expect(source, `${file} no longer exists`).toBeDefined();
    const { code } = source!;
    const hasRawInsert = rawInsertSites(code) > 0;
    const hasSend = SEND_PATTERNS.some((p) => p.test(code));
    expect(entry.reason.length, `${file}: give a reason a reviewer can check`).toBeGreaterThan(20);

    switch (entry.kind) {
      case 'eligibility':
        expect(
          ELIGIBILITY_MARKERS.some((m) => code.includes(m)),
          `${file} is classified eligibility but calls none of ${ELIGIBILITY_MARKERS.join(', ')}`,
        ).toBe(true);
        break;
      case 'lifecycle': {
        for (const t of entry.types) expect(LIFECYCLE_TYPES).toContain(t);
        const quoted = [...code.matchAll(/\btype:\s*['"]([A-Za-z0-9_.-]+)['"]/g)].map((m) => m[1]);
        // `type: CommandTypes.X` resolves through the real registry, so an
        // operator command named by constant is caught like a literal.
        const byConstant = [...code.matchAll(/\btype:\s*CommandTypes\.([A-Z0-9_]+)/g)].map((m) => {
          const value = (CommandTypes as Record<string, string>)[m[1]!];
          expect(value, `${file}: CommandTypes.${m[1]} does not exist`).toBeDefined();
          return value;
        });
        const literals = [...quoted, ...byConstant];
        expect(literals.length, `${file}: no command type literal found`).toBeGreaterThan(0);
        for (const literal of literals) {
          expect(entry.types, `${file} names command type '${literal}'`).toContain(literal);
        }
        break;
      }
      case 'chokepoint':
        expect(hasRawInsert, `${file} writes device_commands directly`).toBe(false);
        if (hasSend) {
          expect(
            code.includes('claimPendingCommandForDelivery('),
            `${file} pushes a command it did not claim through claimPendingCommandForDelivery`,
          ).toBe(true);
        }
        break;
      case 'remote_gated':
        expect(hasRawInsert, `${file} writes device_commands directly`).toBe(false);
        expect(
          code.includes('checkRemoteAccess') || code.includes('remoteWsAuthorization'),
          `${file} is classified remote_gated but has no remote-access gate`,
        ).toBe(true);
        break;
      case 'socket_only':
        expect(hasRawInsert, `${file} writes device_commands directly`).toBe(false);
        expect(code.includes('insertQueuedCommandInTransaction('), `${file} persists commands`).toBe(false);
        break;
      case 'primitive':
        expect(entry.defines.test(code), `${file} no longer matches ${entry.defines}`).toBe(true);
        break;
    }
  });
});

/**
 * The text of the function (or route handler) that starts at `anchor`, up to
 * its closing brace. For an anchor ending in `(` the parameter list is skipped
 * by paren matching first (parameters may carry multi-line type literals);
 * the body is then the first `{` that ends a line, which also skips inline
 * type literals in a return type (`Promise<{ id: string } | null>`).
 */
function bodyAfter(file: string, anchor: string): string {
  const source = byFile.get(file);
  if (!source) throw new Error(`${file} not found`);
  const code = source.code;
  const start = code.indexOf(anchor);
  if (start < 0) throw new Error(`${anchor} not found in ${file}`);
  let from = start + anchor.length;
  if (anchor.endsWith('(')) {
    let parens = 1;
    while (from < code.length && parens > 0) {
      if (code[from] === '(') parens++;
      else if (code[from] === ')') parens--;
      from++;
    }
  }
  const open = code.indexOf('{\n', from);
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const ch = code[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return code.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces after ${anchor} in ${file}`);
}

/**
 * The layers the `socket_only`, `remote_gated` and `chokepoint` kinds rely on.
 * Each guard is pinned to the function that must carry it, so removing one
 * fails here rather than silently widening every classified caller.
 */
const GUARDS: Array<{ name: string; file: string; anchor: string; markers: string[] }> = [
  {
    name: 'the agent socket upgrade refuses a parked device',
    file: 'routes/agentWs.ts',
    anchor: 'export async function validateAgentToken(',
    markers: ['isUnassignedPoolOrgType(device.organizationType)'],
  },
  {
    // The decision both the per-frame and the batched re-check (#13656 W2c) apply.
    name: 'the periodic socket re-check refuses a parked device',
    file: 'routes/agentWs.ts',
    anchor: 'function decideAgentAuthorization(',
    markers: ['isUnassignedPoolOrgType(row.orgType)'],
  },
  {
    name: 'the socket send primitive refuses non-removal commands for a parked connection',
    file: 'routes/agentWs.ts',
    anchor: 'function commandSendRefusal(',
    markers: ['conn.parked', 'isParkedDeliverableCommandType('],
  },
  {
    name: 'the ordinary socket write consults the shared send refusal',
    file: 'routes/agentWs.ts',
    anchor: 'function writeAdmittedCommand(',
    markers: ['commandSendRefusal(conn, command)'],
  },
  ...[
    'export function sendCommandToAgent(', 'export function writeCommandToLocalSocket(', 'function recordThenWrite(',
  ].map((anchor) => ({
    name: `${anchor} writes only through that check`, file: 'routes/agentWs.ts', anchor, markers: ['writeAdmittedCommand('],
  })),
  {
    // W03b (#12956): the one-shot send of an unattended Wisp attempt.
    name: 'the one-shot socket send consults the shared send refusal',
    file: 'routes/agentWs.ts',
    anchor: 'export function sendCommandToAgentOnce(',
    markers: ['commandSendRefusal(conn, command)'],
  },
  {
    name: 'the single-row push claim hands the device org type to the shared claim-time eligibility (which cancels non-removal rows for a parked device)',
    file: 'services/commandDispatch.ts',
    anchor: 'async function claimInSavepoint(',
    markers: ['orgType: organizations.type', 'orgType: candidate.orgType', 'partitionClaimable('],
  },
  {
    name: 'the batch claim reads the device org type',
    file: 'services/commandDispatch.ts',
    anchor: 'export async function claimPendingCommandsForDevice(',
    markers: ['orgType: organizations.type'],
  },
  {
    name: 'the narrowed (parked) claim cancels refused rows instead of leaving them pending',
    file: 'services/commandDispatch.ts',
    anchor: 'export async function claimPendingCommandsForDevice(',
    markers: [
      'isUnassignedPoolOrgType(parkedDevice.orgType)',
      'notInArray(deviceCommands.type, [...typeAllowlist])',
      'partitionClaimable(tx, parkedDevice, refused)',
    ],
  },
  {
    name: 'claim-time eligibility cancels non-removal rows for a parked device',
    file: 'services/commandClaimEligibility.ts',
    anchor: 'export async function partitionClaimable(',
    markers: ['isUnassignedPoolOrgType(device.orgType)'],
  },
  {
    name: 'the transactional insert chokepoint refuses a parked device',
    file: 'services/commandQueueInsert.ts',
    anchor: 'export async function insertQueuedCommandInTransaction(',
    markers: ['assertCommandDeliverable('],
  },
  {
    name: 'the dev push binary download (agent-token authenticated) refuses a parked device',
    file: 'routes/devPush.ts',
    anchor: "devPushRoutes.get('/push/download/:token', async (c) =>",
    markers: ['innerJoin(organizations', 'isUnassignedPoolOrgType(agentDevice.orgType)'],
  },
];

describe('parked-device delivery guards stay in place', () => {
  it.each(GUARDS)('$name', ({ file, anchor, markers }) => {
    const body = bodyAfter(file, anchor);
    for (const marker of markers) {
      expect(body, `${file} ${anchor} lost ${marker}`).toContain(marker);
    }
  });
});

/**
 * New commands for a device whose organization or partner is not active are
 * refused at every insert (services/tenantWorkEligibility.ts). Same scan as
 * above, insert sites only: every file that writes device_commands directly
 * either calls the tenant check or is a lifecycle file whose every command
 * type is in the removal-and-teardown allowlist; files that write only through
 * insertQueuedCommandInTransaction are covered by the chokepoint, which must
 * itself call the check, as must the other enqueue seams.
 */
const TENANT_MARKERS = ['assertDeviceTenantAcceptsCommand(', 'deviceTenantAcceptsCommand('];
const TENANT_GATED_SEAMS = [
  'services/commandQueue.ts',
  'services/commandQueueInsert.ts',
  'services/dispatchDeviceCommand.ts',
  'services/scriptDispatch.ts',
];

describe('a command frame reaches an agent socket in two places only', () => {
  it('both behind the shared send refusal, so no caller can write around it', () => {
    const code = SOURCE.find((s) => s.file === 'routes/agentWs.ts')!.code;
    const callers = [...code.matchAll(/(?<!function )\bwriteCommandFrame\(/g)]
      .map(({ index }) => [...code.slice(0, index).matchAll(/^(?:export )?(?:async )?function (\w+)\(/gm)].at(-1)![1]);
    expect(callers).toEqual(['writeAdmittedCommand', 'sendCommandToAgentOnce']);
  });
});

describe('device_commands insert sites refuse a tenant that is not active', () => {
  it.each(TENANT_GATED_SEAMS)('%s calls the tenant check', (file) => {
    const source = byFile.get(file);
    expect(source, `${file} no longer exists`).toBeDefined();
    expect(TENANT_MARKERS.some((m) => source!.code.includes(m)), `${file} lost the tenant check`).toBe(true);
  });

  it('every raw insert site calls the tenant check or inserts only removal and teardown types', () => {
    const rawInsertFiles = [...new Set(
      hits.filter((h) => rawInsertSites(byFile.get(h.file)!.code) > 0).map((h) => h.file),
    )].sort();
    expect(rawInsertFiles.length).toBeGreaterThan(5);
    const ungated = rawInsertFiles.filter((file) => {
      const { code } = byFile.get(file)!;
      if (TENANT_MARKERS.some((m) => code.includes(m))) return false;
      const entry = CLASSIFICATION[file];
      return !(entry?.kind === 'lifecycle'
        && entry.types.every((t) => REMOVAL_AND_TEARDOWN_COMMAND_TYPES.includes(t)));
    });
    expect(ungated).toEqual([]);
  });
});

/**
 * Direct inserts per file, pinned. The file-level check above passes a second
 * insert added to a file that already calls the tenant check, so a new insert
 * (in a listed file or a new one) must change this table: gate it with the
 * tenant check, or insert only removal and teardown types, then raise the count.
 */
const RAW_INSERT_SITE_COUNTS: Record<string, number> = {
  'jobs/pamActuationWorker.ts': 1,
  'routes/admin/abuse.ts': 1,
  'routes/agents/helpers.ts': 2,
  'routes/devices/actuateElevation.ts': 1,
  'routes/mobile.ts': 1,
  'services/commandQueue.ts': 2,
  'services/commandQueueInsert.ts': 1,
  'services/desktopSessionStop.ts': 1,
  // The removal drain's queue, and the re-delivery of a failed device-remove
  // hand-off before its deadline (#12714). Both insert only self_uninstall.
  'services/deviceUninstallDrain.ts': 2,
  'services/tenantOffboarding.ts': 1,
  'services/wakeOnLan.ts': 1,
};

/**
 * Updates that set a command back to `pending`, pinned. Each re-pends a row
 * that already passed the insert checks; a new one (a retry of a failed
 * command, say) must be checked for a tenant that is not active first.
 */
const REPENDING_SITE_COUNTS: Record<string, number> = {
  // Delivery release and refused-delivery expiry of a claimed row (fenced on status 'sent').
  'services/commandDispatch.ts': 2,
  // Re-arm of a desktop_stream_stop the claim refused, a teardown type.
  'services/commandQueue.ts': 1,
  // Gives a schedule_reboot the patch job owes a device back to the heartbeat when a push claimed it (status 'sent',
  // fenced on that claim and a minute old) and never wrote it (#14423). It only undoes a claim; the heartbeat then
  // claims it again through claimPendingCommandForDelivery with every claim-time check, a parked device included.
  'services/patchJobFinalizer.ts': 1,
};

function countsBy(count: (code: string) => number): Record<string, number> {
  return Object.fromEntries(
    SOURCE.map((s) => [s.file, count(s.code)] as const).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b)),
  );
}

describe('device_commands write sites are pinned', () => {
  it('finds aliased, interpolated, trailing-comma and raw SQL inserts', () => {
    expect(rawInsertSites('await db.insert(deviceCommands).values({});')).toBe(1);
    expect(rawInsertSites('await tx.insert(schema.deviceCommands).values({});')).toBe(1);
    expect(rawInsertSites('import { deviceCommands as commandRows } from "../db/schema";\nawait db.insert(commandRows).values({});')).toBe(1);
    expect(rawInsertSites('const rows = deviceCommands;\nawait db.insert(rows).values({});')).toBe(1);
    expect(rawInsertSites('await db.insert(\n  deviceCommands,\n).values({});')).toBe(1);
    expect(rawInsertSites('await db.execute(sql`INSERT INTO ${deviceCommands} (id) VALUES (${id})`);')).toBe(1);
    expect(rawInsertSites('await db.execute(sql`INSERT INTO device_commands (id) VALUES (${id})`);')).toBe(1);
    expect(rawInsertSites('await db.execute(sql`insert into "public"."device_commands" (id) values (${id})`);')).toBe(1);
    expect(rawInsertSites('await db.insert(deviceResults).values({});')).toBe(0);
  });

  it('finds updates that set a command back to pending, and only those', () => {
    expect(rependingSites("await db.update(deviceCommands).set({ status: 'pending' }).where(eq(deviceCommands.id, id));")).toBe(1);
    expect(rependingSites("await db.update(deviceCommands).set(flag ? { status: 'pending' } : { status: 'pending', result: null }).where(x);")).toBe(1);
    expect(rependingSites('const rows = deviceCommands;\nawait db.update(rows).set({ status: "pending" }).where(x);')).toBe(1);
    expect(rependingSites("await db.execute(sql`UPDATE device_commands c SET status = 'pending', executed_at = NULL WHERE c.id = ${id}`);")).toBe(1);
    expect(rependingSites("await db.execute(sql`UPDATE ${deviceCommands} SET ${deviceCommands.status} = 'pending' WHERE id = ${id}`);")).toBe(1);
    expect(rependingSites("await db.update(deviceCommands).set({ status: 'cancelled' }).where(eq(deviceCommands.status, 'pending'));")).toBe(0);
    expect(rependingSites("await db.execute(sql`UPDATE device_commands SET status='cancelled' WHERE status='pending'`);")).toBe(0);
  });

  it('direct inserts per file match the pinned counts', () => {
    expect(countsBy(rawInsertSites)).toEqual(RAW_INSERT_SITE_COUNTS);
  });

  it('updates that re-pend a command match the pinned counts', () => {
    expect(countsBy(rependingSites)).toEqual(REPENDING_SITE_COUNTS);
  });
});
