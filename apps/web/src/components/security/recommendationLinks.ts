// Where a recommendation is done. Each link opens what its own words say: the
// devices as they report now. The number on the card is of the last readings of
// the score, which no list can be asked for.
import type { FilterCondition } from '@breeze/shared';
import { securityListHref } from './securityListHref';
import { filterOf } from './threats/findingFilters';
import { findingsHref } from './threats/findingLinks';

const devices = (path: string, field: string, value: string | number | boolean, operator: FilterCondition['operator'] = 'equals') =>
  securityListHref(`/security/${path}`, { field: `securityStatus.${field}`, operator, value });

export const RECOMMENDATION_LINKS = {
  unprotected: devices('antivirus', 'antivirusStatus', 'unprotected'),
  activeThreats: findingsHref(filterOf({ source: ['breeze'], state: ['open'] }), { sort: 'detectedAt.desc' }),
  firewallOff: devices('firewall', 'firewallEnabled', false),
  unencrypted: devices('encryption', 'encryptionStatus', 'unencrypted'),
  partlyEncrypted: devices('encryption', 'encryptionStatus', 'partial'),
  passwordsNonCompliant: devices('password-policy', 'passwordPolicyCompliant', false),
  manyAdmins: devices('admin-audit', 'adminAccounts', 2, 'greaterThan'),
  adminAccounts: '/security/admin-audit#issue=all',
  defaultAccounts: '/security/admin-audit#issue=default_account',
  criticalPatches: '/patches#compliance&status=critical',
  configurationPolicies: '/configuration-policies',
} as const;
export type RecommendationLink = keyof typeof RECOMMENDATION_LINKS;

/** The devices that have the problem now, by category; the mixed vulnerability category has a list for each cause. */
const CATEGORY_LINKS: Readonly<Record<string, readonly RecommendationLink[]>> = {
  antivirus: ['unprotected'],
  firewall: ['firewallOff'],
  encryption: ['unencrypted', 'partlyEncrypted'],
  password_policy: ['passwordsNonCompliant'],
  admin_accounts: ['manyAdmins'],
  patch_compliance: ['criticalPatches'],
  vulnerability_management: ['activeThreats'],
};

/** By recommendation, the link of each of its steps in their order; null for a step that is done outside the console. */
const STEP_LINKS: Readonly<Record<string, ReadonlyArray<RecommendationLink | null>>> = {
  'rec-enable-av': ['unprotected', null, 'activeThreats'],
  'rec-active-threats': ['activeThreats', 'firewallOff', 'criticalPatches'],
  'rec-enable-firewall': [null, 'firewallOff', null],
  'rec-enable-encryption': [null, 'unencrypted', 'partlyEncrypted'],
  'rec-password-policy': ['passwordsNonCompliant', 'passwordsNonCompliant', null],
  'rec-admin-accounts': ['manyAdmins', 'adminAccounts', 'defaultAccounts'],
  'rec-patch-compliance': ['criticalPatches', 'configurationPolicies', null],
};

const own = <T>(map: Readonly<Record<string, T>>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);

export const categoryLinks = (category: string): readonly RecommendationLink[] => own(CATEGORY_LINKS, category) ?? [];
export const stepLink = (id: string, step: number): RecommendationLink | null => own(STEP_LINKS, id)?.[step] ?? null;
