/**
 * STATIC INVENTORY — every terminal write the release worker makes is listed
 * with the Wisp disposition it records (#12956 W02 Task 6, R2/R3; plan D4,
 * wave map C7 "Disposition").
 *
 * A Wisp attempt (`trigger_kind = 'wisp_assessment'`) records `wisp_dispatch`
 * in the same statement that moves it out of `executing`. This test parses the
 * source with the TypeScript compiler (comments never count), finds every
 * `failIntent(` and `terminalizeIntent(` call in `intentReleaseWorker.ts`, and
 * fails when the set differs from the reviewed map below, keyed by enclosing
 * function and the call's error code / target status (never by line number):
 *
 *  - a `failIntent` call is `not_dispatched` exactly when it does not pass
 *    `executed: true` (a stop before the tool ran), and `indeterminate`
 *    exactly when it does (the tool ran or may have run);
 *  - `failIntent`'s own terminal write, `releaseApprovedIntent`'s and those
 *    of its tail `completeReleasedIntent` (#12956 W03b: shared with the
 *    unattended delivery) pass a `wispDispatch` in the patch;
 *  - the pause back to `approved` (kill, inactive grant, unavailable ceiling)
 *    is a `transitionIntent` call and writes no disposition.
 *
 * The inline chat release (`aiAgentSdk.ts`) also moves intents out of
 * `executing`, but only intents its own chat session created: those calls are
 * listed as "never a Wisp intent", and the file is checked to create no Wisp
 * row.
 *
 * A new terminal write fails here. Decide its disposition from affirmative
 * evidence (`not_dispatched` only when nothing can have been sent) and list it.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const API_SRC = resolve(import.meta.dirname, '..');
const WORKER = resolve(API_SRC, 'jobs/intentReleaseWorker.ts');
const CHAT_SDK = resolve(API_SRC, 'services/aiAgentSdk.ts');

type Disposition =
  | 'not_dispatched'
  | 'indeterminate'
  | 'from the classifier (wispDispatch in the patch)'
  | 'from failIntent options.executed (wispDispatch in the patch)'
  | 'never a Wisp intent: an invoked-flow release';

interface Entry { disposition: Disposition; count: number }

/** `failIntent(intent, <code>, ...)` calls, keyed `<function>::<code expression>`. */
const FAIL_INTENT_CALLS: Record<string, Entry> = {
  // An invoked-flow release (`intent.invokedFlowId`) never reaches a tool; a Wisp
  // proposal is a core tool, never a flow tool. The disposition rule still holds.
  'releaseInvokedFlowIntent::approver_required': { disposition: 'not_dispatched', count: 1 },
  'releaseInvokedFlowIntent::actor_invalid': { disposition: 'not_dispatched', count: 1 },
  'releaseInvokedFlowIntent::execution_error': { disposition: 'not_dispatched', count: 1 },
  'releaseInvokedFlowIntent::outcome.code': { disposition: 'not_dispatched', count: 1 },
  'failOnPlaintextSecretGuard::SECRET_SEAL_INVARIANT_VIOLATED_ERROR_CODE': { disposition: 'indeterminate', count: 1 },
  // Every stop before the tool ran: revalidation, the user-owned approver,
  // digest, checkpoint, session, the MCP and Operator ledgers.
  'releaseApprovedIntent::revalidation.errorCode': { disposition: 'not_dispatched', count: 1 },
  'releaseApprovedIntent::approver_required': { disposition: 'not_dispatched', count: 1 },
  'releaseApprovedIntent::actor_invalid': { disposition: 'not_dispatched', count: 1 },
  'releaseApprovedIntent::rbac_denied': { disposition: 'not_dispatched', count: 1 },
  // Feature maturity registry: the tool's feature is hidden; refused before any dispatch.
  'releaseApprovedIntent::tool_unavailable': { disposition: 'not_dispatched', count: 1 },
  'releaseApprovedIntent::digest_required': { disposition: 'not_dispatched', count: 1 },
  'releaseApprovedIntent::digest_check_failed': { disposition: 'not_dispatched', count: 1 },
  'releaseApprovedIntent::content_changed': { disposition: 'not_dispatched', count: 1 },
  'releaseApprovedIntent::checkpoint_unavailable': { disposition: 'not_dispatched', count: 1 },
  'releaseApprovedIntent::session_required': { disposition: 'not_dispatched', count: 1 },
  'releaseApprovedIntent::mcp_ledger_unavailable': { disposition: 'not_dispatched', count: 1 },
  'releaseApprovedIntent::operator_ledger_unavailable': { disposition: 'not_dispatched', count: 1 },
  // The dispatch threw a typed refusal raised before the outbound call.
  'releaseApprovedIntent::CALLER_VERIFICATION_REQUIRED_CODE': { disposition: 'not_dispatched', count: 1 },
  'releaseApprovedIntent::flow_builtin_not_run': { disposition: 'not_dispatched', count: 1 },
  'releaseApprovedIntent::connection_unavailable': { disposition: 'not_dispatched', count: 1 },
  // The tool threw: it ran or may have run.
  'releaseApprovedIntent::execution_error': { disposition: 'indeterminate', count: 1 },
};

/** `terminalizeIntent(intent, <to>, ...)` calls, keyed `<function>::<to>`. */
const TERMINALIZE_CALLS: Record<string, Entry> = {
  'failIntent::failed': { disposition: 'from failIntent options.executed (wispDispatch in the patch)', count: 1 },
  'releaseInvokedFlowIntent::completed': { disposition: 'never a Wisp intent: an invoked-flow release', count: 1 },
  // The write for a device-command report that arrived before the dispatch
  // threw (the report decides, whatever followed it).
  'releaseApprovedIntent::failed': { disposition: 'from the classifier (wispDispatch in the patch)', count: 1 },
  // #12956 W03b: the release's tail, extracted so the unattended delivery ends
  // an attempt the same way: the returned-error write and the completion.
  'completeReleasedIntent::failed': { disposition: 'from the classifier (wispDispatch in the patch)', count: 1 },
  'completeReleasedIntent::completed': { disposition: 'from the classifier (wispDispatch in the patch)', count: 1 },
  // #12956 W02 Task 7 (plan D6): the stale-approval refusal of a Wisp restart
  // (wisp_service_running / wisp_service_unconfirmed), written in the claim
  // transaction before anything is sent.
  'claimWispServiceRestart::failed': { disposition: 'not_dispatched', count: 1 },
};

/** `transitionIntent(` calls in the inline chat release (aiAgentSdk.ts), keyed by function. */
const CHAT_TRANSITIONS: Record<string, string> = {
  transitionIntentAndPublish: 'never a Wisp intent: terminalizes only an intent this chat session created (source chat)',
  createGatedSessionPreToolUse: 'never a Wisp intent: claims only the intent this chat session just created (source chat)',
};

interface CallSite { fn: string; callee: string; key: string; args: readonly ts.Expression[]; sf: ts.SourceFile }

function parse(path: string): ts.SourceFile {
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function enclosingFunctionName(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name && ts.isIdentifier(p.name)) return p.name.text;
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name)) {
      return p.parent.name.text;
    }
  }
  return '<module>';
}

function argKey(expr: ts.Expression | undefined, sf: ts.SourceFile): string {
  if (!expr) return '<none>';
  if (ts.isStringLiteral(expr)) return expr.text;
  return expr.getText(sf).replace(/\s+/g, ' ');
}

function callsTo(sf: ts.SourceFile, names: readonly string[]): CallSite[] {
  const out: CallSite[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && names.includes(node.expression.text)) {
      const fn = enclosingFunctionName(node);
      out.push({ fn, callee: node.expression.text, key: `${fn}::${argKey(node.arguments[1], sf)}`, args: node.arguments, sf });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function counts(sites: CallSite[]): Record<string, number> {
  const c: Record<string, number> = {};
  for (const s of sites) c[s.key] = (c[s.key] ?? 0) + 1;
  return c;
}

function objectHasProperty(expr: ts.Expression | undefined, name: string, value?: string): boolean {
  if (!expr || !ts.isObjectLiteralExpression(expr)) return false;
  return expr.properties.some((p) => {
    if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === name) {
      return value === undefined || p.initializer.getText().trim() === value;
    }
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) return value === undefined;
    return false;
  });
}

describe('intentReleaseWorker — every terminal write records a Wisp disposition (#12956 W02)', () => {
  const sf = parse(WORKER);

  it('the failIntent call sites equal the reviewed map', () => {
    const sites = callsTo(sf, ['failIntent']).filter((s) => s.fn !== '<module>');
    const expected = Object.fromEntries(Object.entries(FAIL_INTENT_CALLS).map(([k, v]) => [k, v.count]));
    expect(counts(sites)).toEqual(expected);
  });

  it('a failIntent call is not_dispatched exactly when it does not pass `executed: true`', () => {
    for (const site of callsTo(sf, ['failIntent'])) {
      const entry = FAIL_INTENT_CALLS[site.key];
      expect(entry, site.key).toBeDefined();
      const executed = objectHasProperty(site.args[2], 'executed', 'true');
      expect(executed ? 'indeterminate' : 'not_dispatched', site.key).toBe(entry!.disposition);
    }
  });

  it('the terminalizeIntent call sites equal the reviewed map', () => {
    expect(counts(callsTo(sf, ['terminalizeIntent']))).toEqual(
      Object.fromEntries(Object.entries(TERMINALIZE_CALLS).map(([k, v]) => [k, v.count])),
    );
  });

  it('every terminalizeIntent call that can carry a Wisp attempt passes wispDispatch in its patch', () => {
    for (const site of callsTo(sf, ['terminalizeIntent'])) {
      const entry = TERMINALIZE_CALLS[site.key]!;
      if (entry.disposition.startsWith('never a Wisp intent')) continue;
      expect(objectHasProperty(site.args[2], 'wispDispatch'), `${site.key} patch carries wispDispatch`).toBe(true);
      if (entry.disposition === 'not_dispatched') {
        // A stop before anything was sent: the classifier's `not_run` evidence, and no `executedAt`.
        expect(site.args[2]!.getText(site.sf).replace(/\s+/g, ' '), site.key).toContain("wispDispatchFor({ kind: 'not_run' })");
        expect(objectHasProperty(site.args[2], 'executedAt'), `${site.key} stamps no executedAt`).toBe(false);
      }
    }
  });

  it('the returned-error write stamps no executedAt for a not_dispatched Wisp attempt (no evidence, no demotion)', () => {
    // `executedAt` is what earns `failed` evidence and demotes a supervised key
    // (`isAttemptedTerminal`); a command that never left the server earns neither.
    const sites = callsTo(sf, ['terminalizeIntent'])
      .filter((s) => s.key === 'releaseApprovedIntent::failed' || s.key === 'completeReleasedIntent::failed');
    expect(sites, 'the returned-error and reported-before-throw terminal writes').toHaveLength(2);
    expect(sites.map((s) => s.args[2]!.getText(sf).replace(/\s+/g, ' ').match(/executedAt: [^,]+,/)?.[0]).sort()).toEqual([
      'executedAt: returnedErrorExecutedAt(reported.disposition),',
      'executedAt: returnedErrorExecutedAt(wispDispatch),',
    ]);
    let helper: ts.FunctionDeclaration | undefined;
    sf.forEachChild((node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'returnedErrorExecutedAt') helper = node;
    });
    expect(helper, 'returnedErrorExecutedAt is declared').toBeDefined();
    expect(helper!.body!.getText(sf).replace(/\s+/g, ' ')).toContain("return wispDispatch === 'not_dispatched' ? null : new Date();");
  });

  it('the only other transition out of executing is the pause back to approved, which writes no disposition', () => {
    const transitions = callsTo(sf, ['transitionIntent']).map((s) => ({
      fn: s.fn,
      from: argKey(s.args[1], sf),
      to: argKey(s.args[2], sf),
      patch: s.args[3]?.getText(sf).replace(/\s+/g, ' ') ?? '<none>',
    }));
    const outOfExecuting = transitions.filter((t) => t.from === 'executing');
    expect(outOfExecuting.map((t) => `${t.fn}:${t.from}->${t.to}`).sort()).toEqual([
      'pauseIntentForRecoverableDenial:executing->approved',
      'terminalizeIntent:executing->to',
    ]);
    const pause = outOfExecuting.find((t) => t.fn === 'pauseIntentForRecoverableDenial')!;
    expect(pause.patch).not.toContain('wispDispatch');
  });
});

describe('aiAgentSdk — the inline chat release never terminalizes a Wisp intent (#12956 W02)', () => {
  const sf = parse(CHAT_SDK);

  it('its transitionIntent calls are exactly the two listed', () => {
    const byFn = counts(callsTo(sf, ['transitionIntent']).map((s) => ({ ...s, key: s.fn })));
    expect(byFn).toEqual(Object.fromEntries(Object.keys(CHAT_TRANSITIONS).map((fn) => [fn, 1])));
  });

  it('it creates only chat intents, never a Wisp assessment proposal', () => {
    const creates = callsTo(sf, ['createActionIntent']);
    expect(creates.length).toBeGreaterThan(0);
    for (const site of creates) {
      expect(objectHasProperty(site.args[1], 'source', "'chat'"), `${site.fn}: source 'chat'`).toBe(true);
      expect(objectHasProperty(site.args[1], 'wispAssessment'), `${site.fn}: no wispAssessment`).toBe(false);
    }
    expect(readFileSync(CHAT_SDK, 'utf8')).not.toMatch(/wispAssessment\s*:/);
  });
});
