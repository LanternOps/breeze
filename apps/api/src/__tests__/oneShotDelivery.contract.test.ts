/**
 * CONTRACT TEST: only the unattended Wisp delivery uses the one-shot delivery
 * primitives (#12956 W03b, B21).
 *
 * The one-shot path (`relay-send-once`, `dispatchClaimedCommandOnce`,
 * `sendCommandToAgentOnce`, `cancelUnwrittenCommand`) answers differently
 * from the ordinary path: it never falls back, never re-reads presence, never
 * releases its send claim and turns every post-enqueue answer into "could not
 * confirm". Every other command keeps the ordinary path, recorded by
 * services/commandDeliveryBaseline.test.ts. This test fails if any API source
 * file other than the files below names one of the primitives.
 *
 * Plain unit test: reads the source tree (listed in
 * .github/scripts/unit-always-tests.txt).
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';

const SRC = resolve(import.meta.dirname, '..');

/** The only API files allowed to name a one-shot primitive, and why. */
const ALLOWED: Record<string, string> = {
  'services/wisp/unattendedDelivery.ts': 'the one caller: claims, delivers once, settles',
  'services/agentCommandOneShot.ts': 'the shared vocabulary (types and the job name)',
  'routes/agentWs.ts': 'defines sendCommandToAgentOnce',
  'services/agentCommandRelay.ts': 'defines dispatchClaimedCommandOnce, re-exports RELAY_SEND_ONCE_JOB_NAME',
  'jobs/agentCommandRelayWorker.ts': 'consumes relay-send-once',
  'services/commandQueue.ts': 'defines cancelUnwrittenCommand',
};

/** Where each primitive is defined: the scan must see it there, or it is scanning nothing. */
const DEFINED_IN: Record<string, string> = {
  RELAY_SEND_ONCE_JOB_NAME: 'services/agentCommandOneShot.ts',
  dispatchClaimedCommandOnce: 'services/agentCommandRelay.ts',
  sendCommandToAgentOnce: 'routes/agentWs.ts',
  cancelUnwrittenCommand: 'services/commandQueue.ts',
};

const IDENTIFIERS = Object.keys(DEFINED_IN);
const IDENTIFIER = new RegExp(`(?<![A-Za-z0-9_$])(?:${IDENTIFIERS.join('|')})(?![A-Za-z0-9_$])`);
// The job name as a string literal in any quote style.
const JOB_NAME_LITERAL = /(['"`])relay-send-once\1/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name === '__snapshots__') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

function references(text: string): boolean {
  return IDENTIFIER.test(text) || JOB_NAME_LITERAL.test(text);
}

describe('contract: one-shot delivery is used only by the unattended Wisp delivery (#12956 W03b)', () => {
  const files = walk(SRC);

  it('scans the API source tree', () => {
    expect(files.length).toBeGreaterThan(500);
    for (const [name, file] of Object.entries(DEFINED_IN)) {
      expect(readFileSync(join(SRC, file), 'utf8'), `${name} is not defined in ${file}`).toMatch(
        new RegExp(`export (?:async )?(?:function|const) ${name}\\b`),
      );
    }
    expect(readFileSync(join(SRC, 'services/agentCommandOneShot.ts'), 'utf8')).toMatch(JOB_NAME_LITERAL);
  });

  it('no file outside the allowlist names RELAY_SEND_ONCE_JOB_NAME, \'relay-send-once\', dispatchClaimedCommandOnce, sendCommandToAgentOnce or cancelUnwrittenCommand', () => {
    const offenders = files
      .map((file) => relative(SRC, file).split('\\').join('/'))
      .filter((rel) => !(rel in ALLOWED))
      .filter((rel) => references(readFileSync(join(SRC, rel), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('every allowlisted file other than the caller exists (a stale entry is removed, not kept)', () => {
    const missing = Object.keys(ALLOWED)
      .filter((rel) => rel !== 'services/wisp/unattendedDelivery.ts')
      .filter((rel) => !existsSync(join(SRC, rel)));
    expect(missing).toEqual([]);
  });

  it('the patterns catch an identifier and the job-name literal, and nothing merely similar', () => {
    expect(references('await dispatchClaimedCommandOnce(binding, cmd)')).toBe(true);
    expect(references("queue.add('relay-send-once', data)")).toBe(true);
    expect(references('import { RELAY_SEND_ONCE_JOB_NAME } from "x"')).toBe(true);
    expect(references('cancelUnwrittenCommand(id)')).toBe(true);
    expect(references('sendCommandToAgentOnce(b, c)')).toBe(true);
    expect(references('sendCommandToAgent(agentId, cmd)')).toBe(false);
    expect(references("queue.add('relay-send', data)")).toBe(false);
    expect(references('dispatchCommandToAgent(agentId, cmd)')).toBe(false);
  });
});
