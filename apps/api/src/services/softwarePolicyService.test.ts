import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SOFTWARE_POLICY_SERVICE = path.join(API_ROOT, 'src/services/softwarePolicyService.ts');

vi.mock('./pamActuationLifecycle', async (importOriginal) => ({
  PamActuationNotFoundError: (await importOriginal<typeof import('./pamActuationLifecycle')>()).PamActuationNotFoundError,
  requestPamCleanup: vi.fn(),
}));

import {
  titleHasVersionRule,
  SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS,
  cleanupSoftwarePolicyElevations,
  compareSoftwareVersions,
  evaluateSoftwareInventory,
  evaluateSoftwareInventoryDetailed,
  matchesSoftwareRule,
  normalizeSoftwarePolicyRules,
  withStableViolationTimestamps,
} from './softwarePolicyService';
import type { SoftwarePolicyViolation } from '../db/schema';
import { matchesRuleName } from './softwareRuleNameMatch';
import { PamActuationNotFoundError, requestPamCleanup } from './pamActuationLifecycle';

describe('softwarePolicyService', () => {
  it('compares semantic-like versions correctly', () => {
    expect(compareSoftwareVersions('121.0.6167.161', '120.9.9999.1')).toBeGreaterThan(0);
    expect(compareSoftwareVersions('1.2.0', '1.2')).toBe(0);
    expect(compareSoftwareVersions('2.0-beta', '2.0-alpha')).toBeGreaterThan(0);
  });

  it('matches software rules with wildcards, vendor, and version bounds', () => {
    const installed = {
      name: 'Google Chrome Enterprise',
      version: '121.0.6167.161',
      vendor: 'Google',
      catalogId: null,
    };

    expect(matchesSoftwareRule(installed, {
      name: 'Google Chrome*',
      vendor: 'Google',
      minVersion: '120.0',
      maxVersion: '121.9',
    })).toBe(true);

    expect(matchesSoftwareRule(installed, {
      name: 'Google Chrome*',
      vendor: 'Mozilla',
    })).toBe(false);
  });

  describe('rule name wildcards are matched in bounded time', () => {
    // Rule names (tenant-written, up to 500 characters, any number of `*`)
    // are matched against device-reported names (up to 500 characters) for
    // every installed row in the compliance worker, so a match must never
    // take more than a bounded amount of work.
    const CALL_BOUND_MS = 1_000;
    const row = (name: string) => ({ name, version: '1.0', vendor: null, catalogId: null });

    it('answers a many-wildcard rule against a long name within the bound', () => {
      const started = Date.now();
      expect(matchesSoftwareRule(row('a'.repeat(500)), { name: '*a*a*a*b' })).toBe(false);
      expect(matchesSoftwareRule(row('a'.repeat(500)), { name: '*a*a*a*a' })).toBe(true);
      expect(Date.now() - started).toBeLessThan(CALL_BOUND_MS);
    });

    it('answers a ten-wildcard rule against a 500-character name within the bound', () => {
      // Isolated process killed at a fixed bound, so a match that never
      // returns fails here instead of hanging the suite.
      const script = `
        const { matchesSoftwareRule } = await import(${JSON.stringify(SOFTWARE_POLICY_SERVICE)});
        const row = { name: ${JSON.stringify('a'.repeat(500))}, version: '1.0', vendor: null, catalogId: null };
        const t = Date.now();
        const matched = matchesSoftwareRule(row, { name: '*a*a*a*a*a*a*a*a*a*a*b' });
        process.stdout.write('\\n' + JSON.stringify({ ms: Date.now() - t, matched }) + '\\n');
        process.exit(0);
      `;
      const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
        cwd: API_ROOT,
        timeout: 30_000,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
      });
      expect(res.signal, `isolated run did not finish: ${res.stderr}`).toBeNull();
      expect(res.status, res.stderr).toBe(0);
      const parsed = JSON.parse(res.stdout.trim().split('\n').pop() ?? '') as { ms: number; matched: boolean };
      expect(parsed.matched).toBe(false);
      expect(parsed.ms).toBeLessThan(CALL_BOUND_MS);
    }, 40_000);

    it('matches exactly what the anchored, case-insensitive wildcard pattern matches', () => {
      // Reference: the pattern the service has always meant — every `*` is
      // "any run of characters except line breaks", everything else is
      // literal, compared case-insensitively, anchored at both ends.
      const reference = (rule: string, name: string) =>
        new RegExp(`^${rule.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*')}$`, 'i').test(name);
      const alphabet = ['a', 'A', 'b', '*', '.', '\\', '(', '$', 'ß', 'K', 'K', 'ı', 'I', 'é', 'É', '\n', '\r', ' ', ' ', '-', '😀'];
      let seed = 1234567;
      const next = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed;
      };
      const randomString = (max: number) => {
        let out = '';
        const len = next() % (max + 1);
        for (let i = 0; i < len; i += 1) out += alphabet[next() % alphabet.length];
        return out;
      };
      for (let i = 0; i < 20_000; i += 1) {
        const rule = randomString(6);
        // Names may contain `*` too: a device can report one, and it is an
        // ordinary character on the name side.
        const name = randomString(8);
        if (rule.length === 0) continue;
        expect(matchesSoftwareRule(row(name), { name: rule }), `${JSON.stringify(rule)} vs ${JSON.stringify(name)}`)
          .toBe(reference(rule, name));
      }
    });
  });

  describe('rule name matching costs no more than the anchored wildcard pattern', () => {
    // The compliance worker matches every installed row of every device
    // against every rule of its policy, every pass. The matcher must stay as
    // cheap as the anchored, case-insensitive pattern it replaced on
    // ordinary inputs. Both are timed in this run, so the bound does not
    // depend on how fast the host is.
    const anchoredPattern = (rule: string, name: string) =>
      new RegExp(`^${rule.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*')}$`, 'i').test(name);
    const ALLOWED_MULTIPLE = 4;
    const NOISE_FLOOR_MS = 2;

    const fastestMs = (run: () => number, reps = 7): number => {
      run(); // warm up
      let best = Number.POSITIVE_INFINITY;
      for (let r = 0; r < reps; r += 1) {
        const started = performance.now();
        run();
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    const pass = (match: (rule: string, name: string) => boolean, rules: string[], names: string[]) => () => {
      let hits = 0;
      for (const name of names) if (rules.some((rule) => match(rule, name))) hits += 1;
      return hits;
    };
    const compare = (rules: string[], names: string[]) => {
      const expected = pass(anchoredPattern, rules, names)();
      expect(pass(matchesRuleName, rules, names)()).toBe(expected);
      const oldMs = fastestMs(pass(anchoredPattern, rules, names));
      const newMs = fastestMs(pass(matchesRuleName, rules, names));
      expect(newMs, `matcher ${newMs.toFixed(2)} ms vs pattern ${oldMs.toFixed(2)} ms`)
        .toBeLessThanOrEqual(oldMs * ALLOWED_MULTIPLE + NOISE_FLOOR_MS);
    };

    it('200 installed rows against 50 wildcard rules', () => {
      const vendors = ['Microsoft', 'Google', 'Adobe', 'Mozilla', 'Oracle', 'Zoom Video', 'Dell', 'Intel', 'NVIDIA', 'Cisco'];
      const products = ['Visual C++ Redistributable (x64)', 'Chrome', 'Acrobat Reader DC', 'Firefox ESR', 'Java 8 Update',
        'Workplace', 'Command Update', 'Graphics Driver', 'Display Container', 'Secure Client - AnyConnect VPN'];
      const names: string[] = [];
      for (let i = 0; i < 200; i += 1) {
        names.push(`${vendors[i % vendors.length]} ${products[(i * 7) % products.length]} ${10 + (i % 13)}.${i % 7}.${1000 + i}`);
      }
      const rules: string[] = [];
      for (let i = 0; i < 50; i += 1) {
        const word = `Product${i}`;
        rules.push(i % 3 === 0 ? `${word}*` : i % 3 === 1 ? `*${word}*` : `Vendor${i} ${word}* (x64)`);
      }
      compare(rules, names);
    });

    it('200 installed rows against 50 literal rules of 500 characters', () => {
      const base = 'Long Product Name '.repeat(28).slice(0, 499);
      const rules = Array.from({ length: 50 }, (_, i) => `${base}${String.fromCharCode(0x41 + (i % 26))}`);
      const names = Array.from({ length: 200 }, (_, i) => `${base}${String.fromCharCode(0x61 + (i % 26))}${i}`.slice(0, 500));
      compare(rules, names);
    });
  });

  it.each(['allowlist', 'blocklist'] as const)('%s: judges SQL Server by its program, not by the row of its instance (#15625)', (mode) => {
    const row = (name: string, version: string | null, kind: string | null) => ({ name, version, vendor: 'Microsoft Corporation', catalogId: null, kind });
    const program = row('Microsoft SQL Server 2019 (64-bit)', null, null);
    const instance = row('Microsoft SQL Server 2019 instance SQLEXPRESS', '15.0.2170.1', 'sql_server_instance');
    const allowed = { software: [{ name: 'Microsoft SQL Server 2019 (64-bit)' }] };
    const every = { software: [{ name: 'Microsoft SQL Server*' }] };
    const violations = evaluateSoftwareInventory(mode, mode === 'allowlist' ? allowed : every, [program, instance]);
    expect(violations.map((violation) => violation.software?.name)).toEqual(mode === 'allowlist' ? [] : [program.name]);

    // The name alone does not take a program out of a policy.
    const sameName = { ...instance, kind: null };
    expect(evaluateSoftwareInventory(mode, mode === 'allowlist' ? allowed : every, [program, sameName]).map((violation) => violation.software?.name))
      .toContain(sameName.name);
  });

  it('evaluates allowlist policies with missing and unauthorized violations', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [
        { name: 'Google Chrome*' },
        { name: '7-Zip', minVersion: '23.0' },
      ],
      allowUnknown: false,
    });

    const violations = evaluateSoftwareInventory('allowlist', rules, [
      { name: 'Google Chrome', version: '121.0', vendor: 'Google', catalogId: null },
      { name: 'VLC Media Player', version: '3.0.20', vendor: 'VideoLAN', catalogId: null },
    ]);

    expect(violations.some((violation) => violation.type === 'unauthorized' && violation.software?.name === 'VLC Media Player')).toBe(true);
    expect(violations.some((violation) => violation.type === 'missing' && violation.rule?.name === '7-Zip')).toBe(true);
  });

  it('evaluates blocklist policies as unauthorized violations', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [{ name: 'TeamViewer*', reason: 'Unapproved remote access tooling' }],
    });

    const violations = evaluateSoftwareInventory('blocklist', rules, [
      { name: 'TeamViewer Host', version: '15.2', vendor: 'TeamViewer', catalogId: null },
      { name: 'Google Chrome', version: '121.0', vendor: 'Google', catalogId: null },
    ]);

    expect(violations).toHaveLength(1);
    expect(violations[0]?.type).toBe('unauthorized');
    expect(violations[0]?.rule?.reason).toBe('Unapproved remote access tooling');
  });

  it('preserves detectedAt timestamps for repeated violations', () => {
    const previousDetectedAt = '2026-01-01T10:00:00.000Z';
    const previousViolations: SoftwarePolicyViolation[] = [{
      type: 'unauthorized',
      software: { name: 'TeamViewer Host', version: '15.2' },
      severity: 'critical',
      detectedAt: previousDetectedAt,
    }];

    const nextViolations: SoftwarePolicyViolation[] = [{
      type: 'unauthorized',
      software: { name: 'TeamViewer Host', version: '15.2' },
      severity: 'critical',
      detectedAt: '2026-02-01T10:00:00.000Z',
    }];

    const stabilized = withStableViolationTimestamps(nextViolations, previousViolations);
    expect(stabilized[0]?.detectedAt).toBe(previousDetectedAt);
  });

  it('drops rules without a name field from normalization', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [
        { name: 'Google Chrome' },
        { vendor: 'Adobe' },
        { name: '' },
        { name: '   ' },
      ],
    });

    expect(rules.software).toHaveLength(1);
    expect(rules.software[0]?.name).toBe('Google Chrome');
  });

  it('normalizeSoftwarePolicyRules reads approved, denied and since like software, and adds no empty list', () => {
    const since = '2027-01-01T00:00:00.000Z';
    expect(normalizeSoftwarePolicyRules({
      software: [{ name: 'A', since }],
      denied: [{ name: ' B ', vendor: 'Example', autoRemove: true, since, other: 1 }, { name: ' ' }, null],
      approved: [{ name: 'C', since: 5 }],
    })).toEqual({
      software: [{ name: 'A', since }],
      denied: [{ name: 'B', vendor: 'Example', autoRemove: true, since }],
      approved: [{ name: 'C' }],
      allowUnknown: false,
    });
    expect(normalizeSoftwarePolicyRules({ software: [], approved: [], denied: 'x' })).toEqual({ software: [], allowUnknown: false });
  });

  it('normalizeSoftwarePolicyRules keeps autoRemove true and drops anything else (#8959)', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [
        { name: 'A', autoRemove: true },
        { name: 'B', autoRemove: false },
        { name: 'C', autoRemove: 'true' },
        { name: 'D' },
      ],
    });
    expect(rules.software.map((r) => r.autoRemove)).toEqual([true, undefined, undefined, undefined]);
    expect(Object.keys(rules.software[1]!)).not.toContain('autoRemove');
  });

  it('treats allowUnknown: false as default when not provided', () => {
    const rules = normalizeSoftwarePolicyRules({ software: [{ name: 'Chrome' }] });
    expect(rules.allowUnknown).toBe(false);
  });

  it('allowUnknown: true skips unauthorized violations for unknowns in allowlist mode', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [{ name: 'Google Chrome*' }],
      allowUnknown: true,
    });

    const violations = evaluateSoftwareInventory('allowlist', rules, [
      { name: 'TeamViewer Host', version: '15.2', vendor: null, catalogId: null },
    ]);

    expect(violations.filter((v) => v.type === 'unauthorized')).toHaveLength(0);
  });

  it('audit mode produces medium severity violations', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [{ name: 'TeamViewer*', reason: 'Unapproved' }],
    });

    const violations = evaluateSoftwareInventory('audit', rules, [
      { name: 'TeamViewer Host', version: '15.2', vendor: 'TeamViewer', catalogId: null },
    ]);

    expect(violations).toHaveLength(1);
    expect(violations[0]?.severity).toBe('medium');
  });

  it('blocklist mode produces critical severity violations', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [{ name: 'TeamViewer*' }],
    });

    const violations = evaluateSoftwareInventory('blocklist', rules, [
      { name: 'TeamViewer Host', version: '15.2', vendor: 'TeamViewer', catalogId: null },
    ]);

    expect(violations).toHaveLength(1);
    expect(violations[0]?.severity).toBe('critical');
  });
});

describe('evaluateSoftwareInventory audit mode', () => {
  it('produces unauthorized violations with medium severity', () => {
    const rules = normalizeSoftwarePolicyRules({ software: [{ name: 'Slack', reason: 'Audit only' }] });
    const inventory = [{ name: 'Slack', version: '4.0.0', vendor: null, catalogId: null }];
    const result = evaluateSoftwareInventory('audit', rules, inventory);

    expect(result).toHaveLength(1);
    expect(result[0]?.type).toBe('unauthorized');
    expect(result[0]?.severity).toBe('medium');
  });

  it('does not produce missing violations in audit mode', () => {
    const rules = normalizeSoftwarePolicyRules({ software: [{ name: 'RequiredApp' }] });
    const result = evaluateSoftwareInventory('audit', rules, []);
    expect(result).toHaveLength(0);
  });
});

describe('compareSoftwareVersions edge cases', () => {
  it('returns 0 for identical versions', () => {
    expect(compareSoftwareVersions('1.2.3', '1.2.3')).toBe(0);
  });

  it('correctly orders 10.x as greater than 9.x', () => {
    expect(compareSoftwareVersions('10.0', '9.9')).toBeGreaterThan(0);
    expect(compareSoftwareVersions('9.9', '10.0')).toBeLessThan(0);
  });

  it('handles empty string inputs', () => {
    expect(compareSoftwareVersions('', '')).toBe(0);
  });
});

/**
 * #5505 D6 — `software_policy_audit.action` is a bare varchar(50) with no enum
 * and no pre-existing const set (softwarePolicies.ts:142), so this object IS
 * the registry. An audit reader must never have to infer the verb, so install
 * events never reuse an uninstall action value.
 */
describe('SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS', () => {
  // Every action string already written to software_policy_audit.action,
  // enumerated from the emitters as of #5506. The point is collision, not
  // completeness: a new install action must not be any of these.
  const EXISTING_ACTIONS = [
    'policy_created',
    'policy_updated',
    'policy_deleted',
    'compliance_check_requested',
    'compliance_check_failed',
    'violation_detected',
    'violation_cleared',
    'remediation_requested',
    'remediation_scheduled',
    'remediation_denied',
    'remediation_deferred',
    'remediation_skipped_unarmed',
    'remediation_manual_override',
    'remediation_command_failed',
    'software_uninstalled',
    'inventory_approve',
    'inventory_deny',
    'inventory_clear',
  ];

  it('exposes exactly the five install actions the contract names', () => {
    expect(SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS).toEqual({
      queued: 'install_queued',
      succeeded: 'install_succeeded',
      failed: 'install_failed',
      gaveUp: 'install_gave_up',
      // #5505 W03: a pass that created nothing and errored on nothing. Before
      // this member the emit site reported such a pass as install_queued.
      skipped: 'install_skipped',
    });
  });

  it('never collides with an existing uninstall or lifecycle action', () => {
    for (const action of Object.values(SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS)) {
      expect(EXISTING_ACTIONS).not.toContain(action);
    }
  });

  it('every value is install-prefixed and fits software_policy_audit.action varchar(50)', () => {
    for (const action of Object.values(SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS)) {
      expect(action.startsWith('install_')).toBe(true);
      expect(action.length).toBeLessThanOrEqual(50);
    }
  });
});

/**
 * #5505 D9 — a `missing` violation is the ONLY place the install path can
 * learn WHAT to install. Before this wave the emission dropped the rule's
 * `catalogId`, and re-matching a violation to its rule by name is not an
 * option: rule names are not unique within a policy and nothing enforces that
 * they are.
 */
describe('permittedOnly allowlist rules (#7947): permitted, not required', () => {
  const ZOOM_CATALOG_ID = '88888888-8888-4888-8888-888888888888';

  it('an allowlist rule with permittedOnly never yields missing', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [{ name: 'Zoom', catalogId: ZOOM_CATALOG_ID, permittedOnly: true }],
      allowUnknown: false,
    });

    const violations = evaluateSoftwareInventory('allowlist', rules, []);
    expect(violations.filter((v) => v.type === 'missing')).toEqual([]);
  });

  it('a permittedOnly rule still makes its installed title authorized', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [{ name: 'Zoom*', permittedOnly: true }],
      allowUnknown: false,
    });

    const { violations, matchedRules } = evaluateSoftwareInventoryDetailed('allowlist', rules, [
      { name: 'Zoom Workplace', version: '6.0', vendor: 'Zoom', catalogId: null },
      { name: 'VLC Media Player', version: '3.0.20', vendor: 'VideoLAN', catalogId: null },
    ]);

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ type: 'unauthorized', software: { name: 'VLC Media Player' } });
    expect([...matchedRules].map((rule) => rule.name)).toEqual(['Zoom*']);
  });

  it('a required rule beside it still yields missing', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [
        { name: 'Zoom', permittedOnly: true },
        { name: '7-Zip' },
      ],
      allowUnknown: true,
    });

    const missing = evaluateSoftwareInventory('allowlist', rules, []).filter((v) => v.type === 'missing');
    expect(missing.map((v) => v.rule?.name)).toEqual(['7-Zip']);
  });

  it('the normalizer keeps permittedOnly true and drops false', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [
        { name: 'Zoom', reason: 'Meetings', permittedOnly: true },
        { name: 'Slack', permittedOnly: false },
        { name: 'Teams', permittedOnly: 'true' },
      ],
    });

    expect(rules.software).toEqual([
      { name: 'Zoom', reason: 'Meetings', permittedOnly: true },
      { name: 'Slack' },
      { name: 'Teams' },
    ]);
  });

  it('the normalizer keeps literalName true and drops false', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [
        { name: 'Weird*App', literalName: true, permittedOnly: true },
        { name: 'Other*', literalName: false },
      ],
    });

    expect(rules.software).toEqual([
      { name: 'Weird*App', literalName: true, permittedOnly: true },
      { name: 'Other*' },
    ]);
    // permittedOnly is written after literalName (the #8959 key goes after it).
    expect(Object.keys(rules.software[0]!)).toEqual(['name', 'literalName', 'permittedOnly']);
  });
});

describe('literalName rules match the inventory name as written', () => {
  it('a literal rule with * matches only the same name', () => {
    expect(matchesRuleName('Foo*', 'foo*', { literal: true })).toBe(true);
    expect(matchesRuleName('Foo*', 'Foobar', { literal: true })).toBe(false);
    expect(matchesRuleName('Foo*', 'Foobar')).toBe(true);
    expect(matchesRuleName('Foo*', 'Foobar', { literal: false })).toBe(true);
  });

  it('a literalName rule with * matches only that exact name', () => {
    const literal = normalizeSoftwarePolicyRules({ software: [{ name: 'Foo*', literalName: true }] }).software[0]!;
    const wildcard = normalizeSoftwarePolicyRules({ software: [{ name: 'Foo*' }] }).software[0]!;
    const row = (name: string) => ({ name, version: '1.0', vendor: null, catalogId: null });

    expect(matchesSoftwareRule(row('FOO*'), literal)).toBe(true);
    expect(matchesSoftwareRule(row('Foobar'), literal)).toBe(false);
    expect(matchesSoftwareRule(row('Foobar'), wildcard)).toBe(true);
  });
});

describe('missing violations carry the rule catalogId', () => {
  const CATALOG_ID = '99999999-9999-4999-8999-999999999999';

  it('emits catalogId and reason from the unmatched rule', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [{ name: '7-Zip', minVersion: '23.0', catalogId: CATALOG_ID, reason: 'Standard archive tool' }],
      allowUnknown: true,
    });

    const violations = evaluateSoftwareInventory('allowlist', rules, []);
    const missing = violations.find((v) => v.type === 'missing');

    expect(missing).toBeDefined();
    expect(missing?.rule).toEqual({
      name: '7-Zip',
      minVersion: '23.0',
      maxVersion: undefined,
      catalogId: CATALOG_ID,
      reason: 'Standard archive tool',
    });
  });

  it('leaves catalogId undefined for a rule that has none — never fabricates one', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [{ name: 'Firefox' }],
      allowUnknown: true,
    });

    const missing = evaluateSoftwareInventory('allowlist', rules, []).find((v) => v.type === 'missing');
    expect(missing?.rule?.name).toBe('Firefox');
    expect(missing?.rule?.catalogId).toBeUndefined();
  });

  /**
   * Contract D9 asks whether the new field changes violation matching.
   * `violationFingerprint` keys a `missing` violation on
   * `type:rule:name:minVersion:maxVersion` only (softwarePolicyService.ts:107-110),
   * so it must NOT. Pinned here so W02 can rely on it: a previously-stored
   * violation with no catalogId still stabilises the new one's detectedAt.
   */
  it('does not disturb detectedAt stabilisation against previously-stored violations', () => {
    const rules = normalizeSoftwarePolicyRules({
      software: [{ name: '7-Zip', catalogId: CATALOG_ID }],
      allowUnknown: true,
    });
    const next = evaluateSoftwareInventory('allowlist', rules, []);

    const previous = [{
      type: 'missing',
      rule: { name: '7-Zip' }, // stored before D9 shipped — no catalogId
      severity: 'high',
      detectedAt: '2026-01-01T00:00:00.000Z',
    }];

    const stabilised = withStableViolationTimestamps(next, previous);
    expect(stabilised[0]?.detectedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(stabilised[0]?.rule?.catalogId).toBe(CATALOG_ID);
  });
});

describe('cleanupSoftwarePolicyElevations', () => {
  it('creates cleanup generations for only the active requests transitioned by the policy removal', async () => {
    const execute = vi.fn().mockResolvedValue({ rows: [{ id: 'elevation-1' }, { id: 'elevation-2' }] });
    const tx = { execute } as any;

    await cleanupSoftwarePolicyElevations(tx, 'policy-1');

    expect(requestPamCleanup).toHaveBeenCalledTimes(2);
    expect(requestPamCleanup).toHaveBeenNthCalledWith(1, tx, {
      elevationRequestId: 'elevation-1', cause: 'policy_removed',
    });
    expect(requestPamCleanup).toHaveBeenNthCalledWith(2, tx, {
      elevationRequestId: 'elevation-2', cause: 'policy_removed',
    });
  });

  it('propagates cleanup failure so the caller transaction rolls back', async () => {
    const tx = { execute: vi.fn().mockResolvedValue({ rows: [{ id: 'elevation-1' }] }) } as any;
    vi.mocked(requestPamCleanup).mockRejectedValueOnce(new Error('cleanup failed'));
    await expect(cleanupSoftwarePolicyElevations(tx, 'policy-1')).rejects.toThrow('cleanup failed');
  });

  // W04 review (#6758): an approved elevation that was never actuated has no
  // pam_actuations row; nothing reached the device, so there is nothing to
  // clean up — it must not roll back the policy deactivation (the expiry
  // enforcer and revoke_elevation read it the same way).
  it('treats a request that was never actuated as nothing to clean up, and keeps going', async () => {
    const tx = { execute: vi.fn().mockResolvedValue({ rows: [{ id: 'elevation-1' }, { id: 'elevation-2' }] }) } as any;
    vi.mocked(requestPamCleanup).mockClear();
    vi.mocked(requestPamCleanup).mockRejectedValueOnce(new PamActuationNotFoundError('elevation-1'));
    await expect(cleanupSoftwarePolicyElevations(tx, 'policy-1')).resolves.toBe(2);
    expect(requestPamCleanup).toHaveBeenCalledTimes(2);
  });
});

describe('titleHasVersionRule', () => {
  const rules = { software: [{ name: 'Foo', maxVersion: '1.9' }, { name: 'Bar*', vendor: 'V', minVersion: '2.0' }, { name: 'Plain' }] };
  it('is true only for a title a version-limited rule names, whatever version is installed', () => {
    expect(titleHasVersionRule(rules, { name: 'foo' })).toBe(true);
    expect(titleHasVersionRule(rules, { name: 'Bar Tools' })).toBe(true);
    expect(titleHasVersionRule(rules, { name: 'Plain' })).toBe(false);
    expect(titleHasVersionRule(rules, {})).toBe(false);
    expect(titleHasVersionRule({ software: [] }, { name: 'Foo' })).toBe(false);
  });
  it('counts a denial of an allowlist, and not an approval', () => {
    const limited = [{ name: 'Foo', maxVersion: '1.9' }];
    expect(titleHasVersionRule({ software: [], denied: limited }, { name: 'Foo' })).toBe(true);
    expect(titleHasVersionRule({ software: [], approved: limited } as never, { name: 'Foo' })).toBe(false);
  });
});

describe('evaluateSoftwareInventoryDetailed: denied and approved', () => {
  const CATALOG = '88888888-8888-4888-8888-888888888888';
  const installed = (name: string, over: Partial<{ version: string | null; vendor: string | null; catalogId: string | null }> = {}) =>
    ({ name, version: '1.0', vendor: 'Example', catalogId: null, ...over });
  const evaluate = (mode: 'allowlist' | 'blocklist' | 'audit', rules: unknown, inventory: ReturnType<typeof installed>[], isArmed?: (rule: { autoRemove?: boolean }) => boolean) =>
    evaluateSoftwareInventoryDetailed(mode, normalizeSoftwarePolicyRules(rules), inventory, isArmed ? { isArmed } : undefined);

  it.each([['strict', false], ['open', true]])('a denied title is critical, on a list that is %s', (_label, allowUnknown) => {
    const { violations } = evaluate('allowlist', { software: [], denied: [{ name: 'Example Toolbar' }], allowUnknown }, [installed('Example Toolbar')]);
    expect(violations).toEqual([expect.objectContaining({
      type: 'unauthorized', severity: 'critical',
      software: { name: 'Example Toolbar', version: '1.0', vendor: 'Example', catalogId: null },
      rule: expect.objectContaining({ list: 'denied', name: 'Example Toolbar' }),
    })]);
  });

  it('denied wins over a permitted and over a required rule, and the required one is still not missing', () => {
    const { violations } = evaluate('allowlist', {
      software: [{ name: 'Example Reader', permittedOnly: true }, { name: 'Example Toolbar' }],
      denied: [{ name: 'Example*' }],
    }, [installed('Example Reader'), installed('Example Toolbar')]);
    expect(violations.map((v) => [v.type, v.severity, v.software?.name])).toEqual([
      ['unauthorized', 'critical', 'Example Reader'], ['unauthorized', 'critical', 'Example Toolbar'],
    ]);
  });

  it('a denial leaves the other titles as they were: unnamed ones are medium and name no rule', () => {
    const { violations } = evaluate('allowlist', { software: [{ name: 'Allowed' }], denied: [{ name: 'Denied' }] },
      [installed('Allowed'), installed('Denied'), installed('Unnamed', { catalogId: CATALOG })]);
    expect(violations).toHaveLength(2);
    expect(violations[1]).toMatchObject({ severity: 'medium', software: { name: 'Unnamed', catalogId: CATALOG } });
    expect(violations[1]).not.toHaveProperty('rule');
  });

  it('approved on a blocklist changes nothing, and denied is not read there or on an audit policy', () => {
    const inventory = [installed('Example Toolbar'), installed('Example Reader')];
    const software = [{ name: 'Example Toolbar' }];
    for (const mode of ['blocklist', 'audit'] as const) {
      const bare = (rules: unknown) => evaluate(mode, rules, inventory).violations.map(({ detectedAt: _at, ...rest }) => rest);
      expect(bare({ software, approved: [{ name: 'Example*' }], denied: [{ name: 'Example Reader' }] })).toEqual(bare({ software }));
    }
  });

  it('a finding from a denial stores the whole rule', () => {
    const rule = { name: 'Example * Bar', vendor: 'Example', minVersion: '0.5', maxVersion: '2.0', catalogId: CATALOG, literalName: true, reason: 'why', since: '2027-01-01T00:00:00.000Z' };
    const row = installed('Example * Bar', { catalogId: CATALOG });
    expect(evaluate('allowlist', { software: [], denied: [rule] }, [row]).violations[0]!.rule).toEqual({ ...rule, list: 'denied' });
    expect(evaluate('blocklist', { software: [rule] }, [row]).violations[0]!.rule).toEqual({ ...rule, list: 'software' });
  });

  it('of several denials, an armed one is stored, and of several armed ones the latest', () => {
    const rules = [
      { name: 'Example*', reason: 'unarmed', since: '2027-03-01T00:00:00.000Z' },
      { name: 'Example Tool*', reason: 'old', autoRemove: true, since: '2027-01-01T00:00:00.000Z' },
      { name: 'Example Toolbar', reason: 'new', autoRemove: true, since: '2027-02-01T00:00:00.000Z' },
      { name: 'Example Too*', reason: 'no since', autoRemove: true },
    ];
    const armed = (rule: { autoRemove?: boolean }) => rule.autoRemove === true;
    for (const [mode, lists] of [['allowlist', { software: [], denied: rules }], ['blocklist', { software: rules }]] as const) {
      expect(evaluate(mode, lists, [installed('Example Toolbar')], armed).violations.map((v) => v.rule?.reason)).toEqual(['new']);
      expect(evaluate(mode, lists, [installed('Example Toolbar')], () => false).violations.map((v) => v.rule?.reason)).toEqual(['unarmed']);
      expect(evaluate(mode, lists, [installed('Example Toolbar')]).violations.map((v) => v.rule?.reason)).toEqual(['unarmed']);
    }
  });

  it('a since that is no time counts as the latest, so that it never shortens a wait', () => {
    const rules = [{ name: 'Example*', reason: 'time', since: '2027-01-01T00:00:00.000Z' }, { name: 'Example T*', reason: 'damaged', since: 'soon' }];
    expect(evaluate('blocklist', { software: rules }, [installed('Example Toolbar')], () => true).violations[0]!.rule?.reason).toBe('damaged');
  });

  it('matched rules are kept per rule, not per name', () => {
    const rules = normalizeSoftwarePolicyRules({ software: [{ name: 'Reader', permittedOnly: true }, { name: 'Reader', minVersion: '2.0' }], denied: [{ name: 'Bar' }] });
    const { matchedRules } = evaluateSoftwareInventoryDetailed('allowlist', rules, [installed('Reader')]);
    expect(matchedRules.has(rules.software[0]!)).toBe(true);
    expect(matchedRules.has(rules.software[1]!)).toBe(false);
  });

  it('a stored finding time survives the facts that this version adds', () => {
    const previous = '2026-01-01T10:00:00.000Z';
    const { violations } = evaluate('blocklist', { software: [{ name: 'Example Toolbar' }] }, [installed('Example Toolbar')]);
    const stored = [{ type: 'unauthorized', software: { name: 'Example Toolbar', version: '1.0' }, rule: { name: 'Example Toolbar' }, detectedAt: previous }];
    expect(withStableViolationTimestamps(violations, stored)[0]).toMatchObject({ detectedAt: previous, rule: { list: 'software' } });
  });
});
