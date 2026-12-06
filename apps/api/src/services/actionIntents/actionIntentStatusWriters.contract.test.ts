/**
 * CONTRACT TEST — every writer of `action_intents` is a reviewed one (#12956
 * W01 Task 13, wave map C1 "The proof: every path that changes an intent's
 * status").
 *
 * Wave map C1 proves a closed Wisp proposal is inert by walking every path
 * that can change an intent's status and naming the status predicate that
 * stops it on a terminal row. That proof only holds while the set of writers
 * is the set it walked. This test rediscovers the set from source on every
 * run and fails when it differs from the reviewed map below:
 *
 *  - every non-test `.ts` under `apps/api/src` and `ee/` is parsed with the
 *    TypeScript compiler, so comments never count;
 *  - a writer is a Drizzle `update(actionIntents)`, a raw SQL
 *    `UPDATE ${actionIntents}` / `UPDATE action_intents` (any case, any
 *    whitespace), or a `transitionIntent(` call outside intentService.ts;
 *  - each is attributed to its enclosing named function (a route handler is
 *    named by its registration, e.g. `approvalRoutes.post('/:id/x')`), and the
 *    map is keyed by FILE + FUNCTION, never by line number;
 *  - per entry the test also checks the columns the write sets (so a
 *    "non-status writer" cannot quietly start writing status), the
 *    from-statuses its predicate names, and its C1 row.
 *
 * A new writer fails "the discovered writers equal the reviewed map". To fix
 * it, read the write, name its from-statuses and decide its C1 row (or that it
 * writes no status); if it can move a terminal row, wave map C1 needs a new
 * row and the closed-proposal integration test
 * (`__tests__/integration/closedProposalInert.integration.test.ts`) a new path.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const API_SRC = resolve(import.meta.dirname, '../..');
const REPO_ROOT = resolve(API_SRC, '../../..');
const ROOTS = [join(REPO_ROOT, 'apps/api/src'), join(REPO_ROOT, 'ee')].filter((dir) => existsSync(dir));
const INTENT_SERVICE = 'apps/api/src/services/actionIntents/intentService.ts';

type Status =
  | 'pending_approval' | 'approved' | 'executing'
  | 'completed' | 'failed' | 'rejected' | 'expired' | 'cancelled';

interface Entry {
  /** Wave map C1 row, or "non-status writer: <column>". */
  c1: string;
  /**
   * The statuses the write's predicate requires. `'caller'`: the predicate is
   * the caller's `from` (transitionIntent itself). `'own_insert'`: the write
   * targets the row its own transaction just inserted (by id only).
   * `'any'`: no status predicate (a column tombstone or a result write).
   */
  from: readonly Status[] | 'caller' | 'own_insert' | 'any';
  /** Writer sites inside this function. */
  sites: number;
  /** Columns the write(s) set: Drizzle keys, raw SQL column names, `...<spread>`, or `status` for a transitionIntent call. */
  writes: readonly string[];
}

/**
 * The reviewed map. Each entry was read at its site; C1 rows are the wave
 * map's numbering.
 */
const WRITERS: Record<string, Entry> = {
  // ---- status writers (wave map C1 rows 1-16) ----
  'apps/api/src/services/approvals/decideApprovalRequest.ts::decideApprovalRequest': {
    c1: 'row 1 (human decide CAS)', from: ['pending_approval'], sites: 1,
    writes: ['status', 'decidedAt', 'decidedByUserId', 'decidedAssuranceLevel', 'decidedVia', '...stampReleaseLease(intentTargetStatus)'],
  },
  "apps/api/src/routes/approvals.ts::approvalRoutes.post('/:id/report-suspicious')": {
    c1: 'row 2 (report-suspicious reject)', from: ['pending_approval'], sites: 1,
    writes: ['status', 'decidedAt', 'decidedByUserId'],
  },
  'apps/api/src/services/scriptProposals/intentLink.ts::denyIntentForProposal': {
    c1: 'row 3 (script-proposal deny)', from: ['pending_approval'], sites: 1,
    writes: ['status', 'decidedAt', 'decidedByUserId', 'errorCode'],
  },
  'apps/api/src/services/actionIntents/policyDecide.ts::runAuthorizeTransaction': {
    c1: 'row 4 (policy authorize CAS, also requires unattempted)', from: ['pending_approval'], sites: 1,
    writes: [
      'status', 'policyDecisionState', 'decidedAt', 'decidedByUserId', 'decidedAssuranceLevel', 'decidedVia', 'releaseBy',
      'policyAuthorizationKey', 'policySnapshotDigest', 'policyClassificationVersion', 'policyReservationId', 'policyKillEpoch',
    ],
  },
  // #12956 W03b (wave map C11): the Wisp unattended decision's authorising CAS, the
  // row 4 shape for a Wisp card (already human_required): it requires pending_approval,
  // no unattended reason yet, and the 120 s window by the statement's own clock.
  'apps/api/src/services/wisp/unattendedDecision.ts::authorizeWispIntent': {
    c1: 'row 4 (policy authorize CAS, Wisp unattended decision; requires no unattended reason and the window)', from: ['pending_approval'], sites: 1,
    writes: [
      'status', 'policy_decision_state', 'decided_via', 'decided_by_user_id', 'decided_assurance_level', 'decided_at', 'release_by',
      'policy_authorization_key', 'policy_snapshot_digest', 'policy_classification_version', 'policy_reservation_id', 'policy_kill_epoch',
      'wisp_unattended_reason', 'wisp_decision_promotion_id',
    ],
  },
  // #12956 W03b Task 6 (wave map C11): the unattended delivery. The claim binds the
  // command in the same transaction that inserted it, only while the release
  // lease holds by the statement's own clock; the withdrawal cancels an
  // authorised attempt that was never bound (a policy row only).
  'apps/api/src/services/wisp/unattendedDelivery.ts::bindAttempt': {
    c1: 'row 9 (Wisp unattended claim; requires the release lease by clock_timestamp())', from: ['approved'], sites: 1,
    writes: ['status', 'execution_started_at', 'wisp_command_id'],
  },
  'apps/api/src/services/wisp/unattendedDelivery.ts::withdrawWispAttempt': {
    c1: 'row 7 (Wisp unattended withdrawal; an unbound policy-authorised attempt only)', from: ['approved'], sites: 1,
    writes: ['status', 'error_code'],
  },
  'apps/api/src/services/actionIntents/intentService.ts::runDeferredHumanFanout': {
    c1: 'row 5 (policy degrade CAS; its winner runs row 6)', from: ['pending_approval'], sites: 1,
    writes: ['policyDecisionState'],
  },
  'apps/api/src/services/actionIntents/intentService.ts::runHumanFanout': {
    c1: 'row 6 (no-approver cancel; reached at creation or through row 5)', from: 'own_insert', sites: 1,
    writes: ['status', 'errorCode', 'decidedAt'],
  },
  'apps/api/src/services/actionIntents/intentService.ts::cancelActionIntent': {
    c1: 'row 7 (cancelActionIntent)', from: ['pending_approval', 'approved'], sites: 1,
    writes: ['status'],
  },
  'apps/api/src/services/actionIntents/intentService.ts::transitionIntent': {
    c1: 'row 8 (transitionIntent; predicate is the caller from-list)', from: 'caller', sites: 1,
    writes: ['status', '...patch'],
  },
  'apps/api/src/jobs/intentReleaseWorker.ts::pauseIntentForRecoverableDenial': {
    c1: 'row 8 caller (executing -> approved)', from: ['executing'], sites: 1, writes: ['status'],
  },
  'apps/api/src/jobs/intentReleaseWorker.ts::terminalizeIntent': {
    c1: 'row 8 caller (executing -> completed/failed)', from: ['executing'], sites: 1, writes: ['status'],
  },
  // #12956 W02 (D6): the Wisp restart claim, one transaction with the stale-approval read.
  'apps/api/src/jobs/intentReleaseWorker.ts::claimWispServiceRestart': {
    c1: 'row 8 caller (approved -> executing; Wisp restart claim, W02 D6)', from: ['approved'], sites: 1, writes: ['status'],
  },
  'apps/api/src/jobs/intentReleaseWorker.ts::releaseApprovedIntent': {
    c1: 'row 8 caller (approved -> executing)', from: ['approved'], sites: 1, writes: ['status'],
  },
  'apps/api/src/services/aiAgentSdk.ts::transitionIntentAndPublish': {
    c1: 'row 8 caller (executing -> completed/failed)', from: ['executing'], sites: 1, writes: ['status'],
  },
  'apps/api/src/services/aiAgentSdk.ts::createGatedSessionPreToolUse': {
    c1: 'row 8 caller (approved -> executing)', from: ['approved'], sites: 1, writes: ['status'],
  },
  'apps/api/src/services/aiOperator/dispatchClaim.ts::claimTaskLinkedIntentForDispatch': {
    c1: 'row 9 (task dispatch claim)', from: ['approved'], sites: 1,
    writes: ['status', 'executedAt', 'executionStartedAt'],
  },
  'apps/api/src/services/aiOperator/dispatchClaim.ts::revertTaskLinkedDispatchClaim': {
    c1: 'row 9 (task dispatch claim revert)', from: ['executing'], sites: 1, writes: ['status'],
  },
  'apps/api/src/services/flows/intentClaimStore.ts::casIntentApprovedToExecuting': {
    c1: 'row 10 (flow claim)', from: ['approved'], sites: 1,
    writes: ['status', 'executedAt', 'executionStartedAt'],
  },
  'apps/api/src/services/flows/intentClaimStore.ts::casIntentApprovedToCancelled': {
    c1: 'row 10 (flow claim refusal)', from: ['approved'], sites: 1,
    writes: ['status', 'errorCode', 'result'],
  },
  'apps/api/src/services/actionIntents/revokeIntentsForSubject.ts::revokeIntentsForSubject': {
    c1: 'row 11 (revokeIntentsForSubject)', from: ['pending_approval', 'approved'], sites: 1,
    writes: ['status', 'result'],
  },
  'apps/api/src/services/aiOperator/planApproval.ts::bumpPlanRevisionInTx': {
    c1: 'row 12 (bumpPlanRevisionInTx)', from: ['pending_approval', 'approved'], sites: 1,
    writes: ['status', 'errorCode'],
  },
  'apps/api/src/services/flows/versions.ts::cancelOpenFlowRunIntents': {
    c1: 'row 13 (cancelOpenFlowRunIntents)', from: ['pending_approval', 'approved'], sites: 1,
    writes: ['status'],
  },
  // W07 (#4176): an AI reply card whose draft no longer stands is withdrawn.
  'apps/api/src/services/ticketReply/cancelOfferedReply.ts::cancelOfferedReplyIntent': {
    c1: 'row 13 (a withdrawal of a stale offer, cancelOpenFlowRunIntents shape)', from: ['pending_approval'], sites: 1,
    writes: ['status'],
  },
  'apps/api/src/jobs/intentExpiryReaper.ts::reapExpiredIntents': {
    c1: 'row 14 (expiry reaper)', from: ['pending_approval', 'approved'], sites: 1, writes: ['status'],
  },
  'apps/api/src/jobs/intentExpiryReaper.ts::reapStaleExecutingIntents': {
    c1: 'row 15 (stale-executing reaper)', from: ['executing'], sites: 1, writes: ['status', 'error_code'],
  },
  // #12956 W02: the same reap for Wisp attempts, one operation group per transaction
  // (reapStaleExecutingWispIntents → reapWispGroup), under the per-operation lock, recording the disposition.
  'apps/api/src/jobs/intentExpiryReaper.ts::reapWispGroup': {
    c1: 'row 15 (stale-executing reaper, Wisp attempts)', from: ['executing'], sites: 1,
    writes: ['status', 'error_code', 'wisp_dispatch'],
  },
  'apps/api/src/services/actionIntents/intentExpiry.ts::closeOutUndecidedIntent': {
    c1: 'row 16 (closeOutUndecidedIntent)', from: ['pending_approval'], sites: 1, writes: ['status'],
  },

  // ---- writers that change no status (wave map C1, "without changing its status") ----
  // #12956 W02 (D7): the fix watch's verdict on a completed Wisp attempt; the lifecycle trigger stamps wisp_verified_at.
  'apps/api/src/services/wisp/serviceVerification.ts::stampWispVerdict': {
    c1: 'non-status writer: wisp_verification', from: 'any', sites: 1, writes: ['wisp_verification'],
  },
  // #12956 W02: a person's acknowledgement of adverse Wisp attempts (wave map C7); the lifecycle trigger stamps wisp_ack_at.
  'apps/api/src/services/wisp/operationSuspension.ts::acknowledgeWispAttempts': {
    c1: 'non-status writer: wisp_ack_by_user_id, wisp_ack_reason', from: 'any', sites: 1, writes: ['wisp_ack_by_user_id', 'wisp_ack_reason'],
  },
  // #12956 W03b (wave map C11): the decision's final refusal (`person:`) and the Ask
  // sample (`sample:`); each only while the row is pending_approval with no reason yet.
  'apps/api/src/services/wisp/unattendedDecision.ts::writeWispRefusal': {
    c1: 'non-status writer: wisp_unattended_reason', from: 'any', sites: 1, writes: ['wisp_unattended_reason'],
  },
  'apps/api/src/services/wisp/unattendedDecision.ts::writeWispSample': {
    c1: 'non-status writer: wisp_unattended_reason', from: 'any', sites: 1, writes: ['wisp_unattended_reason'],
  },
  // #12956 W03b (plan D12, C13): the report phase of a policy-authorised Wisp attempt,
  // forward only (NULL → attempt → final); never a status.
  'apps/api/src/services/wisp/actionReports.ts::reportOnTransaction': {
    c1: 'non-status writer: wisp_reported', from: 'any', sites: 1, writes: ['wisp_reported'],
  },
  'apps/api/src/jobs/aiToolOutputRetention.ts::nullIntentResultsBatch': {
    c1: 'non-status writer: result', from: 'any', sites: 1, writes: ['result'],
  },
  'apps/api/src/jobs/intentExpiryReaper.ts::redactExpiredUnrevealedSecrets': {
    c1: 'non-status writer: result', from: 'any', sites: 1, writes: ['result'],
  },
  'apps/api/src/services/actionIntents/resultSecrets.ts::burnTemporaryPassword': {
    c1: 'non-status writer: result', from: 'any', sites: 1, writes: ['result'],
  },
  'apps/api/src/services/ticketService.ts::moveTicketOrg': {
    c1: 'non-status writer: scope_ticket_id', from: 'any', sites: 1, writes: ['scopeTicketId'],
  },
  'apps/api/src/services/ticketMerge/movers.ts::carryMergedTombstonesInTx': {
    c1: 'non-status writer: scope_ticket_id', from: 'any', sites: 1, writes: ['scope_ticket_id'],
  },
  'apps/api/src/services/deviceOrgMove/moveDeviceOrgInTransaction.ts::moveDeviceOrgInTransaction': {
    c1: 'non-status writer: scope_device_id, scope_ticket_id', from: 'any', sites: 2,
    writes: ['scope_device_id', 'scope_ticket_id'],
  },
  // #13217: an org merge clears the loser's ticket pointers before tickets repoint.
  'apps/api/src/services/orgMergeIntentScope.ts::detachLoserTicketScopedIntents': {
    c1: 'non-status writer: scope_ticket_id', from: 'any', sites: 1, writes: ['scope_ticket_id'],
  },
  'apps/api/src/services/deviceInstallBoundary/handlers/workInFlight.ts::run': {
    c1: 'non-status writer: scope_device_id', from: 'any', sites: 1, writes: ['scope_device_id'],
  },
  'apps/api/src/services/callerVerification/dispatch.ts::markDispatch': {
    c1: 'non-status writer: dispatch_started_at', from: 'any', sites: 1, writes: ['dispatchStartedAt'],
  },
  // #12388 (#4176 W05): a resolved ticket or a superseded run pulls its pending
  // cards' approval deadline to now(); the predicate is `a.status =
  // 'pending_approval'`, so a decided or terminal card is never touched. The
  // status change stays the expiry reaper's (row 16, closeOutUndecidedIntent).
  'apps/api/src/services/aiAgents/ticketWorkCards.ts::expireTicketWorkCards': {
    c1: 'non-status writer: approval_expires_at', from: 'any', sites: 1, writes: ['approval_expires_at'],
  },
};

const STATUS_COLUMNS = new Set(['status', 'errorCode', 'error_code']);

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name === '__snapshots__' || name === 'dist') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** The source with every comment blanked (same length, newlines kept), via the compiler's own comment ranges. */
function stripComments(sf: ts.SourceFile): string {
  const text = sf.getFullText();
  const ranges = new Map<number, number>();
  const collect = (node: ts.Node) => {
    for (const r of ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []) ranges.set(r.pos, r.end);
    for (const r of ts.getTrailingCommentRanges(text, node.getEnd()) ?? []) ranges.set(r.pos, r.end);
    for (const child of node.getChildren(sf)) collect(child);
  };
  collect(sf);
  let out = text;
  for (const [pos, end] of ranges) {
    out = out.slice(0, pos) + text.slice(pos, end).replace(/[^\n]/g, ' ') + out.slice(end);
  }
  return out;
}

/** The innermost node whose span contains `pos`. */
function nodeAt(sf: ts.SourceFile, pos: number): ts.Node {
  let found: ts.Node = sf;
  const visit = (node: ts.Node) => {
    if (pos >= node.getStart(sf) && pos < node.getEnd()) {
      found = node;
      ts.forEachChild(node, visit);
    }
  };
  ts.forEachChild(sf, visit);
  return found;
}

/** The enclosing named function; anonymous callbacks resolve outward, a route handler to its registration. */
function enclosingFunction(node: ts.Node, sf: ts.SourceFile): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isFunctionDeclaration(n) && n.name) return n.name.text;
    if (ts.isMethodDeclaration(n)) return n.name.getText(sf);
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
      const p = n.parent;
      if (ts.isVariableDeclaration(p)) return p.name.getText(sf);
      if (ts.isPropertyAssignment(p)) return p.name.getText(sf);
      if (
        ts.isCallExpression(p)
        && ts.isPropertyAccessExpression(p.expression)
        && /Routes?$/.test(p.expression.expression.getText(sf))
        && p.arguments[0]
        && ts.isStringLiteralLike(p.arguments[0])
      ) {
        return `${p.expression.getText(sf)}('${p.arguments[0].text}')`;
      }
    }
  }
  return '<module>';
}

/** From an `update(` call, the whole fluent chain: `.update(x).set(...).where(...)...`. */
function outermostChain(call: ts.Node): ts.Node {
  let n = call;
  while (
    n.parent
    && ((ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n)
      || (ts.isCallExpression(n.parent) && n.parent.expression === n))
  ) {
    n = n.parent;
  }
  return n;
}

/** The arguments of each `.<method>(...)` call in a fluent chain. */
function chainCalls(chain: ts.Node, method: string): ts.NodeArray<ts.Expression>[] {
  const out: ts.NodeArray<ts.Expression>[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === method) out.push(n.arguments);
      visit(n.expression);
    } else if (ts.isPropertyAccessExpression(n)) {
      visit(n.expression);
    }
  };
  visit(chain);
  return out;
}

function drizzleSetColumns(chain: ts.Node, sf: ts.SourceFile): string[] {
  const sets = chainCalls(chain, 'set');
  if (sets.length !== 1) return [`<${sets.length} .set() calls>`];
  const arg = sets[0]![0];
  if (!arg || !ts.isObjectLiteralExpression(arg)) return ['<non-literal .set()>'];
  return arg.properties.map((p) => (ts.isSpreadAssignment(p) ? `...${p.expression.getText(sf)}` : p.name!.getText(sf)));
}

/** The top-level `col = …` names between SET and WHERE/FROM/RETURNING. */
function rawSetColumns(sqlText: string): string[] {
  const m = /\bSET\b([\s\S]*?)(?:\bWHERE\b|\bFROM\b|\bRETURNING\b|$)/i.exec(sqlText);
  if (!m) return ['<no SET>'];
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of m[1]!) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  return parts.map((part) => /^\s*"?([a-z_]+)"?\s*=/i.exec(part)?.[1] ?? `<unparsed: ${part.trim().slice(0, 40)}>`);
}

/** A template literal's text with each `${expr}` kept as written. */
function templateText(node: ts.Node, sf: ts.SourceFile): string {
  if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((s) => '${' + s.expression.getText(sf) + '}' + s.literal.text).join('');
  }
  return node.getText(sf);
}

interface Site {
  key: string;
  kind: 'drizzle' | 'raw' | 'transitionIntent';
  /** The write's whole text: the fluent chain, the SQL template, or the call. */
  text: string;
  writes: string[];
  /** For a transitionIntent call: its `from` argument as written. */
  fromArg?: string;
}

const DRIZZLE = /\bupdate\(\s*(?:\w+\.)?actionIntents\b/g;
const RAW = /\bUPDATE\s+(?:\$\{\s*(?:\w+\.)?actionIntents\s*\}|"?action_intents"?)(?![\w"])/gi;
const TRANSITION = /\btransitionIntent\s*\(/g;

/**
 * An independent count of writer sites from the syntax tree alone (no regex
 * over the file, no comment stripping): `update(actionIntents)` calls, SQL
 * templates or strings containing `UPDATE ${actionIntents}` /
 * `UPDATE action_intents`, and `transitionIntent(` calls outside
 * intentService.ts. Compared per file with the text scan, so neither can miss
 * a form the other sees.
 */
function astSiteCount(sf: ts.SourceFile, rel: string): number {
  let n = 0;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : null;
      const arg0 = node.arguments[0];
      const arg0Name = arg0 && ts.isPropertyAccessExpression(arg0) ? arg0.name.text : arg0 && ts.isIdentifier(arg0) ? arg0.text : null;
      if (name === 'update' && arg0Name === 'actionIntents') n += 1;
      if (name === 'transitionIntent' && rel !== INTENT_SERVICE) n += 1;
    }
    if (ts.isTemplateExpression(node)) {
      n += (templateText(node, sf).match(RAW) ?? []).length;
    } else if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) {
      n += (node.text.match(RAW) ?? []).length;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}

function discover(): { sites: Site[]; regexHits: Map<string, number>; astHits: Map<string, number>; aliasImports: string[] } {
  const sites: Site[] = [];
  const regexHits = new Map<string, number>();
  const astHits = new Map<string, number>();
  const aliasImports: string[] = [];
  for (const root of ROOTS) {
    for (const full of walk(root)) {
      const raw = readFileSync(full, 'utf8');
      if (!/actionIntents|action_intents|transitionIntent/i.test(raw)) continue;
      const rel = relative(REPO_ROOT, full);
      const sf = ts.createSourceFile(full, raw, ts.ScriptTarget.Latest, true);
      const text = stripComments(sf);
      if (/\bactionIntents\s+as\s+\w+/.test(text)) aliasImports.push(rel);

      const record = (site: Site) => sites.push(site);
      let hits = 0;

      for (const m of text.matchAll(DRIZZLE)) {
        hits += 1;
        const node = nodeAt(sf, m.index!);
        let call: ts.Node = node;
        while (call && !ts.isCallExpression(call)) call = call.parent;
        const chain = outermostChain(call);
        record({
          key: `${rel}::${enclosingFunction(call, sf)}`,
          kind: 'drizzle',
          text: chain.getText(sf),
          writes: drizzleSetColumns(chain, sf),
        });
      }
      for (const m of text.matchAll(RAW)) {
        hits += 1;
        let node: ts.Node = nodeAt(sf, m.index!);
        while (node.parent && !ts.isTemplateExpression(node) && !ts.isNoSubstitutionTemplateLiteral(node) && !ts.isStringLiteral(node)) {
          node = node.parent;
        }
        const sqlText = templateText(node, sf);
        // One template may hold the UPDATE after a CTE; read SET from the UPDATE on.
        const fromUpdate = sqlText.slice(sqlText.search(/\bUPDATE\b/i));
        record({ key: `${rel}::${enclosingFunction(node, sf)}`, kind: 'raw', text: sqlText, writes: rawSetColumns(fromUpdate) });
      }
      if (rel !== INTENT_SERVICE) {
        for (const m of text.matchAll(TRANSITION)) {
          hits += 1;
          let call: ts.Node = nodeAt(sf, m.index!);
          while (call && !ts.isCallExpression(call)) call = call.parent;
          const c = call as ts.CallExpression;
          record({
            key: `${rel}::${enclosingFunction(c, sf)}`,
            kind: 'transitionIntent',
            text: c.getText(sf),
            writes: ['status'],
            fromArg: c.arguments[1]?.getText(sf),
          });
        }
      }
      if (hits > 0) regexHits.set(rel, hits);
      const fromAst = astSiteCount(sf, rel);
      if (fromAst > 0) astHits.set(rel, fromAst);
    }
  }
  return { sites, regexHits, astHits, aliasImports };
}

const { sites, regexHits, astHits, aliasImports } = discover();
const byKey = new Map<string, Site[]>();
for (const site of sites) byKey.set(site.key, [...(byKey.get(site.key) ?? []), site]);

function quoted(status: string): RegExp {
  return new RegExp(`['"]${status}['"]`);
}

describe('action_intents writers (wave map C1)', () => {
  it('the comment-stripped text scan and the syntax tree find the same sites in every file (guards the scanner itself)', () => {
    expect(Object.fromEntries(regexHits)).toEqual(Object.fromEntries(astHits));
    expect(sites.length).toBe([...regexHits.values()].reduce((a, b) => a + b, 0));
    expect(sites.length).toBeGreaterThanOrEqual(30);
    expect(sites.every((s) => !s.key.endsWith('::<module>')), 'every writer sits in a named function').toBe(true);
  });

  it('no file imports actionIntents under an alias (the scanner matches the canonical name)', () => {
    expect(aliasImports).toEqual([]);
  });

  it('the discovered (file, function) writers equal the reviewed map', () => {
    const discovered = [...byKey.keys()].sort();
    const reviewed = Object.keys(WRITERS).sort();
    const added = discovered.filter((k) => !reviewed.includes(k));
    const removed = reviewed.filter((k) => !discovered.includes(k));
    expect(
      { added, removed },
      'A new action_intents writer must be reviewed: name its from-statuses and its wave map C1 row (or that it changes no status) in WRITERS.',
    ).toEqual({ added: [], removed: [] });
  });

  it.each(Object.entries(WRITERS))('%s', (key, entry) => {
    const found = byKey.get(key) ?? [];
    expect(found, 'site count').toHaveLength(entry.sites);

    const writes = [...new Set(found.flatMap((s) => s.writes))].sort();
    expect(writes, 'columns set').toEqual([...entry.writes].sort());

    const isStatusWriter = !entry.c1.startsWith('non-status writer:');
    if (isStatusWriter) {
      expect(entry.c1).toMatch(/^row (1[0-6]|[1-9])\b/);
    } else {
      expect(entry.from).toBe('any');
      expect(writes.filter((c) => STATUS_COLUMNS.has(c)), 'a non-status writer sets no status or error_code').toEqual([]);
    }

    if (Array.isArray(entry.from)) {
      for (const site of found) {
        if (site.kind === 'transitionIntent') {
          // The from-list is the call's second argument.
          const named = entry.from.map((s) => `'${s}'`);
          expect(named, `${key}: transitionIntent from`).toContain(site.fromArg);
        } else {
          for (const status of entry.from) expect(site.text, `${key}: predicate names ${status}`).toMatch(quoted(status));
        }
      }
    }
  });

  it("runDeferredHumanFanout's CAS requires status = 'pending_approval' (C1 rows 5-6, Task 8)", () => {
    const [site] = byKey.get('apps/api/src/services/actionIntents/intentService.ts::runDeferredHumanFanout') ?? [];
    expect(site).toBeDefined();
    const sf = ts.createSourceFile('chain.ts', site!.text, ts.ScriptTarget.Latest, true);
    const chain = sf.statements[0] as ts.ExpressionStatement;
    const wheres = chainCalls(chain.expression, 'where').map((args) => args.map((a) => a.getText(sf)).join(',').replace(/\s+/g, ''));
    expect(wheres).toHaveLength(1);
    expect(wheres[0]).toContain("eq(actionIntents.status,'pending_approval')");
    expect(wheres[0]).toContain("eq(actionIntents.policyDecisionState,'unattempted')");
  });
});
