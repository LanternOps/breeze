import { z } from 'zod';

export const softwarePolicyRuleSchema = z.object({
  name: z.string().min(1).max(500),
  vendor: z.string().min(1).max(200).optional(),
  minVersion: z.string().min(1).max(100).optional(),
  maxVersion: z.string().min(1).max(100).optional(),
  catalogId: z.string().guid().optional(),
  reason: z.string().min(1).max(1000).optional(),
  // A name taken from inventory is matched as written: `*` in it is a character,
  // not a wildcard. Written by the inventory approve/deny writes when the
  // inventory name contains `*`.
  literalName: z.boolean().optional(),
  // Allowlist-only keys (#7947)
  // `true` means an allowlist rule permits the title where it is installed and
  // asks for it nowhere: no `missing` violation, no service check, no install.
  permittedOnly: z.boolean().optional(),
  // Blocklist-only keys (#8959), also valid on a rule in `denied` of an allowlist
  // `true` means "keep removing": the title is uninstalled from every device
  // the list governs whenever it is found, while enforcement is on, even with
  // the policy's automatic uninstall off. Arming it needs devices.execute.
  autoRemove: z.boolean().optional(),
  // When this denial started (ISO instant). Only the server sets it: answers
  // show it, and a value in a request is never stored.
  since: z.string().datetime({ offset: true }).optional(),
});

/**
 * A rule of `approved` or `denied` in a request. A blank name is refused: the
 * server drops such a rule, and a list left without a rule would read as a list
 * that the request cleared.
 */
export const oppositeListRuleSchema = softwarePolicyRuleSchema.extend({
  name: z.string().min(1).max(500).regex(/\S/, 'name must not be blank'),
});

export type SoftwarePolicyRule = z.infer<typeof softwarePolicyRuleSchema>;
export type SoftwarePolicyRuleMode = 'allowlist' | 'blocklist' | 'audit';

/**
 * Rule keys that only one mode reads. The marked blocks here and in the schema
 * are where #7947 and #8959 each add their own keys (one line in the schema,
 * one line in this map).
 */
export const MODE_ONLY_RULE_KEYS: Readonly<Record<string, 'allowlist' | 'blocklist'>> = {
  // Allowlist-only keys (#7947)
  permittedOnly: 'allowlist',
  // Blocklist-only keys (#8959)
  autoRemove: 'blocklist',
};

/**
 * The rule lists of a software policy. `software` is what the mode says;
 * `approved` and `denied` hold the opposite answer beside it.
 */
export const SOFTWARE_RULE_LISTS = ['software', 'approved', 'denied'] as const;
export type SoftwareRuleList = (typeof SOFTWARE_RULE_LISTS)[number];

/** The one mode that may hold the list. `software` is valid in every mode. */
export const MODE_ONLY_RULE_LISTS = { approved: 'blocklist', denied: 'allowlist' } as const;

/** The keys of MODE_ONLY_RULE_KEYS that a rule in an opposite list may carry. */
const OPPOSITE_LIST_RULE_KEYS: Readonly<Record<keyof typeof MODE_ONLY_RULE_LISTS, readonly string[]>> = {
  approved: [],
  denied: ['autoRemove'],
};

/**
 * Every rule of a list that carries a mode-only key with a true value where it
 * is not valid: in `software` under another mode, in `approved` and `denied`
 * by the list alone (ruleListModeIssues says which mode may hold them).
 */
export function ruleKeyModeIssues(
  mode: SoftwarePolicyRuleMode,
  rules: ReadonlyArray<Record<string, unknown>>,
  list: SoftwareRuleList = 'software',
): Array<{ index: number; key: string }> {
  const issues: Array<{ index: number; key: string }> = [];
  rules.forEach((rule, index) => {
    if (!rule || typeof rule !== 'object') return;
    for (const [key, onlyMode] of Object.entries(MODE_ONLY_RULE_KEYS)) {
      const valid = list === 'software' ? onlyMode === mode : OPPOSITE_LIST_RULE_KEYS[list].includes(key);
      if (rule[key] === true && !valid) issues.push({ index, key });
    }
  });
  return issues;
}

/** The lists with entries that a policy of this mode may not hold. An empty list is no issue. */
export function ruleListModeIssues(
  mode: SoftwarePolicyRuleMode,
  rules: Record<string, unknown>,
): SoftwareRuleList[] {
  return SOFTWARE_RULE_LISTS.filter((list) => {
    if (list === 'software' || MODE_ONLY_RULE_LISTS[list] === mode) return false;
    const entries = rules[list];
    return Array.isArray(entries) && entries.length > 0;
  });
}
