/**
 * One source of truth for the plain-language score explanations on the fleet
 * vulnerabilities page — column-header tooltips, drawer title attrs, and the
 * KEV badge all pull from here so the phrasing can't drift.
 *
 * `security:vulnExplanations.risk` must track the actual formula in
 * apps/api/src/services/vulnerabilityRiskScore.ts (computeRiskScore): CVSS×10
 * is the spine, EPSS adds up to 10 points, and KEV CVEs are floored to 80 then
 * nudged +5 — so a known-exploited CVE never scores below 85.
 *
 * Functions, not constants: the language is applied after the page was drawn,
 * so a text made when this file loads would stay English.
 */
import { i18n } from '@/lib/i18n';

export const riskExplanation = (): string => i18n.t('security:vulnExplanations.risk');

export const cvssExplanation = (): string => i18n.t('security:vulnExplanations.cvss');

export const epssExplanation = (): string => i18n.t('security:vulnExplanations.epss');

export const kevExplanation = (): string => i18n.t('security:vulnExplanations.kev');

/**
 * The one definition of "is there a patch?" on the page (#9533). The By-software
 * Patch column, the By-CVE Patch column and the "Patch ready" tile all use it;
 * "Ready" is exactly what Remediate installs (apps/api/src/services/
 * vulnerabilityRemediation.ts resolveRemediationTargets).
 */
export const patchExplanation = (): string => i18n.t('security:vulnExplanations.patch');
