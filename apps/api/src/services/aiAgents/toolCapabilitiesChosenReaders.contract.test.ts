/**
 * CONTRACT — agent tool grants W2 (#13236), spec §5.1: the picker's
 * chosen-in-full record (`ai_agents.tool_capabilities_chosen`) has NO effect on
 * authority. It is never merged, snapshotted, or read by the guardrail,
 * admission, dispatch or release paths; `tool_allowlist` is the agent's grant.
 *
 * A tripwire for a NEW named use, not proof: the resolvers read whole rows
 * (so the column is physically present there and dropped by
 * `normalizeAgentPolicy`), and a filename scan cannot see that. The proof is
 * the integration test aiAgentToolCapabilitiesChosen.integration.test.ts,
 * which drives the real write, admission, dispatch and release paths.
 *
 * Reads the source tree with comments stripped; no vi.mock.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';

const SRC = resolve(import.meta.dirname, '../..');
const EE = resolve(import.meta.dirname, '../../../../../ee');
const NAMES = /\btoolCapabilitiesChosen\b|\btool_capabilities_chosen\b/;

/** Every module allowed to name the column, and why. */
const ALLOWED: Record<string, string> = {
  'db/schema/aiAgents.ts': 'the Drizzle column',
  'services/aiAgents/agentService.ts': 'validates and writes the record on create/update',
  'services/aiAgents/researchAgentEdit.ts': 'pins the record to [] on a research create',
  'services/aiAgents/toolGrantReview.ts': 'the agents-list badge count (display only)',
  'routes/aiAgents.ts': 'returns the record on the DTO and the badge count on the list',
  'services/tenantExportPolicyRegistry.ts': 'export classification (excludedOpen)',
};

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

const stripComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

function namedUses(): string[] {
  const found: string[] = [];
  for (const file of walk(SRC)) {
    if (NAMES.test(stripComments(readFileSync(file, 'utf8')))) found.push(relative(SRC, file));
  }
  for (const file of walk(EE)) {
    if (NAMES.test(stripComments(readFileSync(file, 'utf8')))) found.push(`ee/${relative(EE, file)}`);
  }
  return found.sort();
}

describe('tool_capabilities_chosen readers (no effect on authority)', () => {
  it('only the allowed modules name the column', () => {
    expect(
      namedUses(),
      'ai_agents.tool_capabilities_chosen has no effect on authority (spec §5.1): a run, guardrail, release, '
        + 'admission, merge or snapshot path must not use it. If this is a new display-only use, add it to ALLOWED '
        + 'with a reason; if it decides what an agent may do, it is a design change that needs its own reviewed plan.',
    ).toEqual(Object.keys(ALLOWED).sort());
  });

  it('scans a real tree (the walk is not vacuous)', () => {
    expect(walk(SRC).length).toBeGreaterThan(500);
    expect(walk(SRC).some((f) => f.endsWith('services/aiAgents/effectivePolicy.ts'))).toBe(true);
  });
});
