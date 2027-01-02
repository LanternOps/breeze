import type { AssuranceLevel, RiskTier } from '@breeze/shared';

/** The names of the approval security rule, for its editor and for the value in force. */
export const TIERS: readonly RiskTier[] = ['low', 'medium', 'high', 'critical'];

export const TIER_LABEL_KEYS: Record<RiskTier, string> = {
  low: 'orgApprovalSecurityTab.riskTiers.low',
  medium: 'orgApprovalSecurityTab.riskTiers.medium',
  high: 'orgApprovalSecurityTab.riskTiers.high',
  critical: 'orgApprovalSecurityTab.riskTiers.critical',
};

export const LEVEL_LABEL_KEYS: Record<AssuranceLevel, string> = {
  1: 'orgApprovalSecurityTab.assuranceLevels.1',
  2: 'orgApprovalSecurityTab.assuranceLevels.2',
  3: 'orgApprovalSecurityTab.assuranceLevels.3',
  4: 'orgApprovalSecurityTab.assuranceLevels.4',
};
