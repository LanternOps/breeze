import { parseHashGrammar } from '@/lib/hashParams';

export const PAM_TABS = ['overview', 'requests', 'rules', 'signer-groups', 'audit'] as const;
export type PamTab = (typeof PAM_TABS)[number];

/** The tab that an address names; what follows it (`#requests&status=denied`) is the tab's own. */
export const pamTabOf = (hash: string): PamTab | undefined =>
  (parseHashGrammar(hash, PAM_TABS).tab as PamTab | null) ?? undefined;
