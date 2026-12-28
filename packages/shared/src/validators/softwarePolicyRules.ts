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
  // Blocklist-only keys (#8959)
  // `true` means "keep removing": the title is uninstalled from every device
  // the list governs whenever it is found, while enforcement is on, even with
  // the policy's automatic uninstall off. Arming it needs devices.execute.
  autoRemove: z.boolean().optional(),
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

/** Every rule that carries a mode-only key with a true value under another mode. */
export function ruleKeyModeIssues(
  mode: SoftwarePolicyRuleMode,
  rules: ReadonlyArray<Record<string, unknown>>,
): Array<{ index: number; key: string }> {
  const issues: Array<{ index: number; key: string }> = [];
  rules.forEach((rule, index) => {
    if (!rule || typeof rule !== 'object') return;
    for (const [key, onlyMode] of Object.entries(MODE_ONLY_RULE_KEYS)) {
      if (rule[key] === true && onlyMode !== mode) issues.push({ index, key });
    }
  });
  return issues;
}
