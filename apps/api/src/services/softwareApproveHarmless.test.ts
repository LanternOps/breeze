/**
 * Section 3 of the spec (vuln-patch/2026-12-27-approve-and-deny-side-by-side):
 * with the same inventory, service states and deciding policy, each finding
 * after an Approve existed before it. So no Approve starts an uninstall or an
 * install, and none gives the install attempts a fresh start.
 *
 * Generated lists, modes, versions, service states and inventories run through
 * the evaluator, the service rules, the install decision and the uninstall
 * arming, once with the real plan of an inventory Approve in front
 * (`planned`), and once with the rule sets written by hand as the spec says
 * (`byHand`).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('./redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));

import type { SoftwarePolicyRuleDefinition, SoftwarePolicyRulesDefinition, SoftwarePolicyViolation } from '../db/schema';
import { decideInstallRemediation } from '../jobs/softwareComplianceWorker';
import { DEFAULT_ALLOWLIST_NAME, DEFAULT_BLOCKLIST_NAME, planDefaultListChange, type DefaultListRow } from './softwareInventoryDefaultLists';
import {
  evaluateSoftwareInventoryDetailed, isArmedDenial, matchArmedUninstallViolations, type SoftwareInventoryRow,
} from './softwarePolicyService';
import { applyServiceRules, requiredRuleMatched, serviceObservationKey, type ServiceObservation } from './softwarePolicyServiceRules';

type Mode = 'allowlist' | 'blocklist' | 'audit';
type Title = { name: string; vendor: string | null };
interface World {
  policy: { mode: Mode; enforceMode: boolean; remediationOptions: { autoUninstall: boolean }; isActive: boolean };
  rules: SoftwarePolicyRulesDefinition;
  inventory: SoftwareInventoryRow[];
  observations: Map<string, ServiceObservation>;
}

const SEVERITIES = ['low', 'medium', 'high', 'critical'];
const NOW = new Date('2027-01-10T00:00:00.000Z');
const NAMES = ['Example Reader', 'Example Toolbar', 'Notes', 'Agent'];
const VENDORS = ['Example', 'Other', null];
const VERSIONS = ['1.0', '2.0', '3.0', null];
const [CAT_A, CAT_B] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const SERVICES = new Map([[CAT_A, ['svc-a', 'svc-a2']], [CAT_B, ['svc-b']]]);

/** mulberry32: the same worlds in every run. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (p: number) => next() < p,
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!,
    many: <T>(max: number, make: () => T) => Array.from({ length: Math.floor(next() * (max + 1)) }, make),
  };
}

function world(seed: number): World {
  const r = random(seed);
  const mode = r.pick(['allowlist', 'allowlist', 'blocklist', 'audit'] as const);
  const rule = (): SoftwarePolicyRuleDefinition => {
    const vendor = r.chance(0.3) ? r.pick(VENDORS) : null;
    const [min, max] = [r.chance(0.3) ? r.pick(VERSIONS) : null, r.chance(0.2) ? r.pick(VERSIONS) : null];
    return {
      name: r.chance(0.25) ? r.pick(['Example*', '*', 'N*']) : r.pick(NAMES),
      ...(vendor ? { vendor } : {}), ...(min ? { minVersion: min } : {}), ...(max ? { maxVersion: max } : {}),
      ...(r.chance(0.5) ? { catalogId: r.pick([CAT_A, CAT_B]) } : {}),
    };
  };
  const denial = () => ({ ...rule(), ...(r.chance(0.4) ? { autoRemove: true } : {}), ...(r.chance(0.5) ? { since: `2027-01-0${r.pick([1, 2, 3])}T00:00:00.000Z` } : {}) });
  const rules: SoftwarePolicyRulesDefinition = {
    software: mode === 'allowlist'
      ? r.many(5, () => ({ ...rule(), ...(r.chance(0.3) ? { permittedOnly: true } : {}) }))
      : r.many(4, denial),
    allowUnknown: mode === 'allowlist' && r.chance(0.4),
    ...(mode === 'allowlist' && r.chance(0.6) ? { denied: r.many(3, denial) } : {}),
    ...(mode === 'blocklist' && r.chance(0.6) ? { approved: r.many(3, rule) } : {}),
  };
  return {
    policy: { mode, enforceMode: r.chance(0.8), remediationOptions: { autoUninstall: r.chance(0.5) }, isActive: true },
    rules,
    inventory: r.many(5, () => ({ name: r.pick(NAMES), version: r.pick(VERSIONS), vendor: r.pick(VENDORS), catalogId: r.chance(0.4) ? r.pick([CAT_A, CAT_B]) : null })),
    observations: new Map(['svc-a', 'svc-a2', 'svc-b'].filter(() => r.chance(0.7)).map((name) => [serviceObservationKey(name), {
      status: r.pick(['running', 'stopped', 'not_found', 'error'] as const),
      observedAt: new Date(NOW.getTime() - (r.chance(0.8) ? 60_000 : 7_200_000)),
      agentSupportsAbsence: r.chance(0.8),
    }])),
  };
}

const sameTitle = (rule: SoftwarePolicyRuleDefinition, title: Title) =>
  rule.name.toLowerCase() === title.name.toLowerCase()
  && (!title.vendor || !rule.vendor || rule.vendor.toLowerCase() === title.vendor.toLowerCase());

/** Spec 4.1 and 4.5: the answer goes on, every denial of the title goes off, and nothing else changes. */
function byHand({ policy, rules }: World, title: Title): SoftwarePolicyRulesDefinition {
  const answer = { name: title.name, ...(title.vendor ? { vendor: title.vendor } : {}) };
  if (policy.mode === 'allowlist') {
    const covered = rules.software.some((rule) => sameTitle(rule, title) && (!rule.vendor || rule.vendor === title.vendor)
      && !rule.minVersion && !rule.maxVersion && !rule.catalogId);
    return {
      ...rules,
      software: covered ? rules.software : [...rules.software, { ...answer, permittedOnly: true }],
      ...(rules.denied ? { denied: rules.denied.filter((rule) => !sameTitle(rule, title)) } : {}),
    };
  }
  // The inventory actions never write an audit policy.
  if (policy.mode === 'audit') return rules;
  return { ...rules, software: rules.software.filter((rule) => !sameTitle(rule, title)), approved: [...(rules.approved ?? []), answer] };
}

/** The rules after an Approve in the inventory, where the policy is the organization's default list. */
function planned({ policy, rules }: World, title: Title): SoftwarePolicyRulesDefinition {
  const row = {
    ...policy, id: 'list', rules, name: policy.mode === 'blocklist' ? DEFAULT_BLOCKLIST_NAME : DEFAULT_ALLOWLIST_NAME,
  } as DefaultListRow;
  const plan = planDefaultListChange({ action: 'approve', rows: [row], titles: [title] });
  // An audit policy under the name is no default list: the answer then goes on a new list that is linked to nothing.
  expect(plan.create).toEqual(policy.mode === 'audit' ? { software: [], approved: [expect.objectContaining({ name: title.name })] } : null);
  return (plan.changed.get('list') as SoftwarePolicyRulesDefinition | undefined) ?? rules;
}

/** One compliance pass over one device, as the worker chains these functions. */
function pass(w: World, rules: SoftwarePolicyRulesDefinition) {
  const evaluated = evaluateSoftwareInventoryDetailed(w.policy.mode, rules, w.inventory, { isArmed: isArmedDenial(w.policy) });
  const findings = applyServiceRules({
    mode: w.policy.mode, violations: evaluated.violations, rules: rules.software, inventoryMatchedRules: evaluated.matchedRules,
    serviceNamesByCatalogId: SERVICES, observations: w.observations, now: NOW,
  });
  const install = decideInstallRemediation({
    violations: findings, previousInstallStatus: null, lastInstallAttempt: null, attempts: 0, now: NOW,
    gracePeriodHours: 0, cooldownMinutes: 0, maxAttempts: 5, capRemaining: 10,
  });
  const title = (v: SoftwarePolicyViolation) => JSON.stringify([v.software?.name, v.software?.version, v.software?.vendor, v.software?.catalogId]);
  const rule = (v: SoftwarePolicyViolation) => JSON.stringify([v.rule?.name, v.rule?.minVersion, v.rule?.maxVersion, v.rule?.catalogId]);
  return {
    // By type, title or required rule, and severity. A wider denial may name another rule than before.
    findings: findings.map((v) => `${v.type} ${v.type === 'unauthorized' ? title(v) : rule(v)} ${SEVERITIES.indexOf(v.severity)}`),
    installs: install.queue ? install.catalogIds : [],
    uninstalls: matchArmedUninstallViolations(w.policy, rules, findings).map(title),
    attemptsReset: !findings.some((v) => v.type === 'missing'
      || (v.type === 'service_unverified' && !requiredRuleMatched(rules.software, evaluated.matchedRules, v.rule))),
  };
}

/**
 * The findings of `after` that `before` lacks, or had milder. A finding can get
 * milder: a denial without a vendor goes off a strict allowlist with one
 * vendor's title, and the title of another vendor is unnamed from then on.
 */
function addedOrWorse(before: string[], after: string[]): string[] {
  const read = (finding: string) => ({ what: finding.slice(0, -2), severity: Number(finding.slice(-1)) });
  const old = before.map(read);
  return after.filter((finding) => {
    const { what, severity } = read(finding);
    const at = old.findIndex((entry) => entry.what === what && entry.severity >= severity);
    if (at >= 0) old.splice(at, 1);
    return at < 0;
  });
}

/** What `after` has more often than `before`. */
function added(before: string[], after: string[]): string[] {
  const left = [...before];
  return after.filter((entry) => {
    const at = left.indexOf(entry);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

const withoutArrays = ({ approved: _approved, denied: _denied, ...rest }: SoftwarePolicyRulesDefinition) => rest;

describe.each([['the plan', planned], ['the rule sets by hand', byHand]])('an Approve adds no finding, no uninstall and no install: %s', (_name, approve) => {
  const seeds = Array.from({ length: 4000 }, (_, seed) => seed);
  const titles = (seed: number): Title => ({ name: NAMES[seed % NAMES.length]!, vendor: VENDORS[seed % VENDORS.length]! });

  it('for generated lists, modes, versions, service states and inventories', () => {
    const seen = { findings: 0, uninstalls: 0, installs: 0, gone: 0, service: 0 };
    for (const seed of seeds) {
      const w = world(seed);
      const [before, after] = [pass(w, w.rules), pass(w, approve(w, titles(seed)))];
      const context = JSON.stringify({ seed, title: titles(seed), ...w }, null, 1);
      expect(addedOrWorse(before.findings, after.findings), context).toEqual([]);
      expect(added(before.uninstalls, after.uninstalls), context).toEqual([]);
      expect(added(before.installs, after.installs), context).toEqual([]);
      expect(after.attemptsReset && !before.attemptsReset, context).toBe(false);
      seen.findings += before.findings.length;
      seen.uninstalls += before.uninstalls.length;
      seen.installs += before.installs.length;
      seen.gone += added(after.findings, before.findings).length;
      seen.service += before.findings.filter((f) => /^(not_running|service_unverified)/.test(f)).length;
    }
    // The generator reaches every part that the claim is about.
    for (const [part, count] of Object.entries(seen)) expect(count, part).toBeGreaterThan(200);
  });

  it('also as an older server sees the rules, without the new arrays', () => {
    for (const seed of seeds) {
      const w = world(seed);
      const before = pass(w, withoutArrays(w.rules));
      const after = pass(w, withoutArrays(approve(w, titles(seed))));
      expect(addedOrWorse(before.findings, after.findings), String(seed)).toEqual([]);
    }
  });

  it('two required rules for one catalog item, the stricter one not met: approving the title changes nothing', () => {
    const w: World = {
      policy: { mode: 'allowlist', enforceMode: true, remediationOptions: { autoUninstall: false }, isActive: true },
      rules: { software: [{ name: 'Agent', catalogId: CAT_B }, { name: 'Agent', catalogId: CAT_B, minVersion: '2.0' }], allowUnknown: false },
      inventory: [{ name: 'Agent', version: '1.0', vendor: 'Example', catalogId: null }],
      observations: new Map([[serviceObservationKey('svc-b'), { status: 'running', observedAt: NOW, agentSupportsAbsence: true }]]),
    };
    const before = pass(w, w.rules);
    expect(before).toMatchObject({ findings: [expect.stringContaining('missing')], installs: [CAT_B], attemptsReset: false });
    const rules = approve(w, { name: 'Agent', vendor: 'Example' });
    expect(rules.software.slice(0, 2)).toEqual(w.rules.software);
    const after = pass(w, rules);
    expect([after.findings, after.installs, after.attemptsReset]).toEqual([before.findings, before.installs, false]);
  });
});
