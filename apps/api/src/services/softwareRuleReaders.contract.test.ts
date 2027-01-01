/**
 * Every reader of a software policy's rules is known. The rules hold three
 * lists: `software`, and beside it `approved` or `denied` with the opposite
 * answer. Code that reads `software` alone sees half of what a person answered,
 * so each such file is listed here with what it reads and why that is enough.
 *
 * A red "new reader" means: read the other lists too, or add an entry that says
 * why one list is right. The scan is by text. It finds `rules.software`,
 * `.software` of a normalized policy, a destructured `{ software }`,
 * `rules -> 'software'` in SQL, the `softwarePolicies.rules` column,
 * `rules.executable`, and each use of the normalizer or of the shared list
 * functions. It does not see rules that are handed on under another name.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const ROOTS = ['apps/api/src', 'apps/web/src'];

type Reader = { reads: 'all lists' } | { reads: 'one list'; because: string; changesIn?: string };
const ALL: Reader = { reads: 'all lists' };
const one = (because: string, changesIn?: string): Reader => ({ reads: 'one list', because, changesIn });

/**
 * `changesIn` names the wave of the plan (vuln-patch/2026-12-27-approve-and-deny-side-by-side)
 * that makes the file read the other lists; that wave changes the entry.
 */
const READERS: Record<string, Reader> = {
  // The saves
  'apps/api/src/routes/softwarePolicies.ts': ALL,
  'apps/api/src/services/aiToolsCompliance.ts': ALL,
  'apps/api/src/services/aiToolsPolicyPrereqs.ts': ALL,
  'apps/api/src/services/softwarePolicyRuleLists.ts': ALL,

  // Findings and removal
  'apps/api/src/services/softwarePolicyRemovalArming.ts': ALL,
  'apps/api/src/services/softwarePolicyService.ts': one('the normalizer reads all lists; the evaluator and the rule arming read software and denied, and an approval decides no finding'),
  'apps/api/src/jobs/softwareComplianceWorker.ts': one('the install count and the service watches concern required rules, which only software holds; the evaluator gets all rules'),
  'apps/api/src/jobs/softwareRemediationWorker.ts': one('it hands all rules to matchArmedUninstallViolations, which reads the list that denies'),
  'apps/api/src/services/softwareUninstallRevalidation.ts': one('it hands all rules to matchArmedUninstallViolations, which reads the list that denies'),
  'apps/api/src/services/softwarePolicyInstallPreview.ts': one('only a required rule installs, and only software holds required rules'),
  'apps/api/src/services/softwarePolicyUninstallCancel.ts': one('the denied titles come from softwarePolicyRemovalArming; it reads software for what an allowlist allows'),
  'apps/api/src/services/configPolicyAutomaticSoftwareChange.ts': one('it hands all rules to softwarePolicyRemovalArming, which reads every list'),

  // The inventory
  'apps/api/src/services/softwareInventoryDefaultLists.ts': ALL,
  'apps/api/src/services/softwareInventoryDenial.ts': one('it asks whether a rule that denies covers the title already, and reads the array that denies, by mode'),
  'apps/api/src/services/softwareListTakeover.ts': one('it counts the rules that come into force, which are those of the list that denies, by mode'),
  'apps/api/src/services/softwareInventoryReads.ts': ALL,
  'apps/api/src/services/softwareInventoryTargets.ts': ALL,
  'apps/api/src/services/softwareRemoval/refusals.ts': ALL,
  'apps/api/src/services/softwareRemoval/summary.ts': one('"keep removing" is a flag on a rule that denies: it reads the array that denies, by mode'),
  'apps/api/src/services/softwareRemoval/preview.ts': one('it hands the default lists to the placement of a Deny, which reads no rule'),
  'apps/api/src/services/softwareKeepRemoving.ts': one('"keep removing" is a flag on a rule that denies: it reads the array that denies, by mode, and software for what an allowlist installs'),

  // Executable rules only
  'apps/api/src/services/pamBridge.ts': one('elevation reads the executable rules; an answer about a title never decides it'),
  'apps/api/src/services/configPolicyExecutableRules.ts': one('it asks whether a policy has executable rules in force'),

  'apps/api/src/services/softwarePolicyExecutableRulesAuthorization.ts': one('it names the executable rules in the text of a refusal'),

  // Generated policies: the generator writes software alone, and no save reaches them
  'apps/api/src/services/securityAgents/managedPolicyGenerator.ts': one('a managed policy holds only required rules'),
  'apps/api/src/services/securityAgents/managedRuleApplicability.ts': one('a managed policy holds only required rules'),
  'apps/api/src/services/securityAgents/coverageRead.ts': one('a managed policy holds only required rules'),
  'apps/api/src/services/securityAgents/coverageReconcileRun.ts': one('a managed policy holds only required rules'),
  'apps/api/src/services/softwareManagedTitles.ts': one('a managed policy holds only required rules'),

  // The policy page. A save without the lists keeps them.
  'apps/web/src/components/software/ComplianceDashboard.tsx': one('the form edits software and does not send the lists it does not show', 'W1'),
  'apps/web/src/components/software/policyRuleRows.ts': ALL,
  'apps/web/src/components/software/softwarePolicyChanges.ts': one('what a policy uninstalls by itself, in the words of the page', 'W4'),
  'apps/web/src/components/configurationPolicies/featureTabs/SoftwarePolicyTab.tsx': one('the summary of the linked policy lists software', 'W4'),
};

/** Source without comments, so that a text about the rules is no reader. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

const READS = [
  // rules.software, rules?.software, (rules as X).software, rules.software[]
  /\brules\b(?:\s+as\s[^;\n]{0,160}?\))?\s*[!?]?\s*\)*\s*\??\.software\b/i,
  // readRules(x).software, normalizeSoftwarePolicyRules(x).software, normalizedRules.software, targetRules.software
  /\w*rules\w*\s*(?:\([^;\n]{0,160}\))?\s*\??\.software\b/i,
  // const { software } = readRules(...)
  /\{[^{}\n]*\bsoftware\b[^{}\n]*\}\s*=\s*[^;\n]*rules/i,
  // ${softwarePolicies.rules} -> 'software'
  /rules\}?\s*->>?\s*'software'/i,
  // The column itself, and the executable rules beside the lists
  /\bsoftwarePolicies\.rules\b/,
  /\brules\b[!?]?\??\.executable\b/,
  /\b(?:normalizeSoftwarePolicyRules|readRuleList|rulesToStore|mergeRuleLists)\s*\(/,
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return ['__tests__', 'node_modules', 'locales'].includes(entry.name) ? [] : sourceFiles(path);
    return /\.(ts|tsx|astro)$/.test(entry.name) && !/\.(test|fixtures|d)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const isReader = (source: string) => READS.some((pattern) => pattern.test(source));

const found = new Map<string, string>();
for (const root of ROOTS) {
  for (const path of sourceFiles(join(REPO, root))) {
    const raw = readFileSync(path, 'utf8');
    if (!raw.includes('software') && !raw.includes('RuleList')) continue;
    const source = code(raw);
    if (isReader(source)) found.set(relative(REPO, path).replaceAll('\\', '/'), source);
  }
}

describe('readers of the rules of a software policy', () => {
  it('every reader is listed, and every entry is still a reader', () => {
    expect([...found.keys()].sort()).toEqual(Object.keys(READERS).sort());
  });

  it('a file listed with all lists names them or uses the shared functions', () => {
    for (const [file, reader] of Object.entries(READERS)) {
      if (reader.reads !== 'all lists') continue;
      expect(found.get(file), file).toMatch(/SOFTWARE_RULE_LISTS|rulesToStore/);
    }
  });

  it.each([
    'const n = rules.software.length;',
    'const n = policy.rules?.software ?? [];',
    'const n = (rules as { software?: unknown } | null)?.software;',
    'const n = normalizeSoftwarePolicyRules(row.rules).software;',
    'for (const rule of readRules(before.rules).software) {}',
    'const { software } = readRules(policy.rules);',
    "sql`${softwarePolicies.rules} -> 'software'`",
    "sql`SELECT rules->'software' FROM software_policies`",
    'db.select({ rules: softwarePolicies.rules })',
    'const n = policy.rules?.executable ?? [];',
  ])('the scan finds %s', (source) => {
    expect(isReader(code(source))).toBe(true);
  });

  it.each([
    'const name = violation.software?.name;',
    '// rules.software is read elsewhere',
    "/** `rules->'software'` */",
    "sql`violation -> 'software' ->> 'name'`",
    "const tab = { type: 'software' };",
  ])('the scan passes over %s', (source) => {
    expect(isReader(code(source))).toBe(false);
  });
});
