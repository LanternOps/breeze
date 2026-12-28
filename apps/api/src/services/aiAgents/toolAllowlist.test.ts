// apps/api/src/services/aiAgents/toolAllowlist.test.ts
import { describe, expect, it } from 'vitest';
import { intersectToolRefs, isToolAllowlisted } from './toolAllowlist';

describe('isToolAllowlisted', () => {
  it('admits every action of a bare tool entry', () => {
    expect(isToolAllowlisted(['manage_services'], 'manage_services', 'restart')).toBe(true);
    expect(isToolAllowlisted(['manage_services'], 'manage_services', 'stop')).toBe(true);
  });

  it('admits the specific tool:action entry and nothing else of that tool', () => {
    expect(isToolAllowlisted(['manage_services:restart'], 'manage_services', 'restart')).toBe(true);
    expect(isToolAllowlisted(['manage_services:restart'], 'manage_services', 'stop')).toBe(false);
  });

  it('refuses a tool that is absent from the allowlist entirely', () => {
    expect(isToolAllowlisted(['get_device_details'], 'manage_services', 'restart')).toBe(false);
    expect(isToolAllowlisted([], 'manage_services', 'restart')).toBe(false);
  });

  // A tool with no action discriminator (the sweep union's
  // `remediate_vulnerability`) can only ever be admitted by a bare entry.
  it('matches on the bare entry only when the action is undefined or null', () => {
    expect(isToolAllowlisted(['remediate_vulnerability'], 'remediate_vulnerability')).toBe(true);
    expect(isToolAllowlisted(['remediate_vulnerability'], 'remediate_vulnerability', null)).toBe(true);
    expect(isToolAllowlisted(['remediate_vulnerability:apply'], 'remediate_vulnerability')).toBe(false);
    expect(isToolAllowlisted(['remediate_vulnerability:apply'], 'remediate_vulnerability', null)).toBe(false);
  });

  // A scoped entry must never be admitted by prefix: `manage_servicesX` and
  // `manage_services:restart` share no admitting relationship with a request
  // for a DIFFERENT tool whose name happens to start the same way.
  it('never matches a different tool by prefix', () => {
    expect(isToolAllowlisted(['manage_services'], 'manage_services_v2', 'restart')).toBe(false);
    expect(isToolAllowlisted(['manage_services:restart'], 'manage', 'services:restart')).toBe(false);
  });
});

describe('intersectToolRefs', () => {
  it('keeps a scoped entry when the other side holds the bare tool (partner ceiling is a wildcard)', () => {
    expect(intersectToolRefs(['manage_services'], ['manage_services:restart']))
      .toEqual(['manage_services:restart']);
    expect(intersectToolRefs(['manage_services:restart'], ['manage_services']))
      .toEqual(['manage_services:restart']);
  });

  it('keeps a bare entry only when both sides are bare', () => {
    expect(intersectToolRefs(['run_script'], ['run_script'])).toEqual(['run_script']);
    expect(intersectToolRefs(['manage_services'], ['manage_services:stop', 'disk_cleanup:execute']))
      .toEqual(['manage_services:stop']);
  });

  it('drops entries the other side never admits', () => {
    expect(intersectToolRefs(['manage_services:restart'], ['manage_services:stop'])).toEqual([]);
    expect(intersectToolRefs(['run_script'], [])).toEqual([]);
  });

  it('is sound and complete against isToolAllowlisted', () => {
    const tools = ['manage_services', 'disk_cleanup', 'run_script'];
    const actions = ['restart', 'execute', null];
    const universe: string[] = [];
    for (const t of tools) { universe.push(t); for (const a of actions) if (a) universe.push(`${t}:${a}`); }
    const subsets = (xs: string[]): string[][] =>
      xs.reduce<string[][]>((acc, x) => acc.concat(acc.map((s) => [...s, x])), [[]]);
    const lists = subsets(universe).filter((s) => s.length <= 3);
    for (const a of lists) for (const b of lists) {
      const merged = intersectToolRefs(a, b);
      for (const t of tools) for (const act of actions) {
        const both = isToolAllowlisted(a, t, act) && isToolAllowlisted(b, t, act);
        expect(isToolAllowlisted(merged, t, act)).toBe(both);
      }
    }
  });
});

// #13236 W1 (T1.6): `intersectToolRefs` moved from `Array.includes` per entry
// to one `Set` per side, so the merge is linear once allowlists can hold
// 1,024 entries. The output (entries AND order) must not change. This is a
// verbatim copy of the implementation before that change, kept as the oracle.
function referenceIntersect(a: readonly string[], b: readonly string[]): string[] {
  const out = new Set<string>();
  const allowlisted = (list: readonly string[], tool: string, action?: string | null) =>
    list.includes(tool) || (action != null && list.includes(`${tool}:${action}`));
  const keep = (from: readonly string[], other: readonly string[]) => {
    for (const entry of from) {
      const colon = entry.indexOf(':');
      const tool = colon === -1 ? entry : entry.slice(0, colon);
      const action = colon === -1 ? undefined : entry.slice(colon + 1);
      if (allowlisted(other, tool, action)) out.add(entry);
    }
  };
  keep(a, b);
  keep(b, a);
  return [...out];
}

// The control: a wrong reference that drops the second (`keep(b, a)`) pass.
function referenceWithoutSecondPass(a: readonly string[], b: readonly string[]): string[] {
  const out = new Set<string>();
  for (const entry of a) {
    const colon = entry.indexOf(':');
    const tool = colon === -1 ? entry : entry.slice(0, colon);
    const action = colon === -1 ? undefined : entry.slice(colon + 1);
    if (b.includes(tool) || (action != null && b.includes(`${tool}:${action}`))) out.add(entry);
  }
  return [...out];
}

// Deterministic PRNG (mulberry32) so a failure reproduces exactly.
function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A small vocabulary so matches, bare/scoped crossings and duplicates are
// common: three tools, each bare and with two actions.
const VOCABULARY = ['tool_a', 'tool_a:x', 'tool_a:y', 'tool_b', 'tool_b:x', 'tool_b:y', 'tool_c', 'tool_c:x', 'tool_c:y'];

function seededPairs(count: number, seed: number): Array<[string[], string[]]> {
  const random = seededRandom(seed);
  const list = () => Array.from({ length: Math.floor(random() * 12) }, () => VOCABULARY[Math.floor(random() * VOCABULARY.length)]!);
  return Array.from({ length: count }, () => [list(), list()] as [string[], string[]]);
}

describe('intersectToolRefs is the same function as before the Set change (#13236 W1)', () => {
  const pairs = seededPairs(500, 13237);

  it('the seeded data exercises bare/scoped crossings, duplicates and empty sides', () => {
    const hasDuplicate = pairs.some(([a]) => new Set(a).size < a.length);
    const hasEmpty = pairs.some(([a, b]) => a.length === 0 || b.length === 0);
    const hasCrossing = pairs.some(([a, b]) => a.some((e) => !e.includes(':') && b.some((f) => f.startsWith(`${e}:`))));
    expect([hasDuplicate, hasEmpty, hasCrossing]).toEqual([true, true, true]);
  });

  it('returns exactly what the reference returns, order included, on 500 seeded pairs', () => {
    const mismatches = pairs.filter(([a, b]) => JSON.stringify(intersectToolRefs(a, b)) !== JSON.stringify(referenceIntersect(a, b)));
    expect(mismatches).toEqual([]);
  });

  it('control: a reference without the second pass disagrees on the same seeded data', () => {
    const mismatches = pairs.filter(([a, b]) => JSON.stringify(intersectToolRefs(a, b)) !== JSON.stringify(referenceWithoutSecondPass(a, b)));
    expect(mismatches.length).toBeGreaterThan(0);
  });
});
