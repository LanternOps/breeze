/**
 * The words the security pages show for the values the API sends. A value that
 * is not known here is shown as it came, in sentence case: a vendor can send any.
 * `t` is that of the `security` namespace.
 */
type Translate = (key: string) => string;
type Raw = string | null | undefined;

const UNKNOWN_KEY = 'securityOtherEdr.severities.unknown';

/** Threat severities, and the priority, impact and effort of a recommendation. */
const SEVERITY_KEYS: Record<string, string> = {
  critical: 'securityOtherEdr.severities.critical',
  high: 'securityOtherEdr.severities.high',
  medium: 'securityOtherEdr.severities.medium',
  low: 'securityOtherEdr.severities.low',
  info: 'securityOtherEdr.severities.info',
  unknown: UNKNOWN_KEY,
};

const THREAT_STATUS_KEYS: Record<string, string> = {
  active: 'securityThreatList.active',
  quarantined: 'securityThreatList.quarantined',
  removed: 'securityThreatList.removed',
  // The file was put back and may run: `allowed` is the stored value.
  allowed: 'securityLabels.threatStatus.restored',
  restored: 'securityLabels.threatStatus.restored',
  open: 'securityOtherEdr.statuses.open',
  in_progress: 'securityOtherEdr.statuses.in_progress',
  mitigated: 'securityOtherEdr.statuses.mitigated',
  resolved: 'securityOtherEdr.statuses.resolved',
  false_positive: 'securityOtherEdr.statuses.false_positive',
  dismissed: 'securityOtherEdr.statuses.dismissed',
  unknown: 'securityOtherEdr.statuses.unknown',
};

const THREAT_CATEGORY_KEYS: Record<string, string> = {
  trojan: 'securityVulnerabilitiesPage.trojan',
  ransomware: 'securityVulnerabilitiesPage.ransomware',
  malware: 'securityVulnerabilitiesPage.malware',
  spyware: 'securityVulnerabilitiesPage.spyware',
  pup: 'securityVulnerabilitiesPage.pup',
  pua: 'securityLabels.threatCategory.pua',
  adware: 'securityLabels.threatCategory.adware',
  unknown: UNKNOWN_KEY,
};

const RECOMMENDATION_STATUS_KEYS: Record<string, string> = {
  open: 'securityRecommendationsPage.open',
  completed: 'securityRecommendationsPage.completed',
  dismissed: 'securityRecommendationsPage.dismissed',
};

const ADMIN_ISSUE_KEYS: Record<string, string> = {
  default_account: 'securityAdminAuditPage.default',
  weak_password: 'securityAdminAuditPage.weakPassword',
  stale_account: 'securityAdminAuditPage.stale',
};

const FACTOR_KEYS: Record<string, string> = {
  overall: 'securityTrendsPage.overall',
  antivirus: 'securityTrendsPage.antivirus',
  firewall: 'securityTrendsPage.firewall',
  encryption: 'securityTrendsPage.encryption',
  password_policy: 'securityTrendsPage.passwordPolicy',
  admin_accounts: 'securityTrendsPage.adminAccounts',
  patch_compliance: 'securityTrendsPage.patchCompliance',
  vulnerability_management: 'securityTrendsPage.vulnMgmt',
  // The parts of the score page.
  av_health: 'securityTrendsPage.antivirus',
  admin_exposure: 'securityTrendsPage.adminAccounts',
  open_ports: 'securityLabels.factor.openPorts',
  os_currency: 'securityLabels.factor.osCurrency',
};

const SCORE_STATUS_KEYS: Record<string, string> = {
  good: 'securityLabels.scoreStatus.good',
  warning: 'securityLabels.scoreStatus.warning',
  critical: 'securityLabels.scoreStatus.critical',
  no_data: 'securityLabels.scoreStatus.noData',
};

const TREND_KEYS: Record<string, string> = {
  improving: 'securityLabels.trend.improving',
  stable: 'securityLabels.trend.stable',
  declining: 'securityLabels.trend.declining',
};

const SCAN_TYPE_KEYS: Record<string, string> = {
  quick: 'securitySecurityScanManager.quickScan',
  full: 'securitySecurityScanManager.fullScan',
  custom: 'securitySecurityScanManager.customScan',
};

const SCAN_STATUS_KEYS: Record<string, string> = {
  queued: 'securityLabels.scanStatus.queued',
  running: 'securityDeviceSecurityStatus.running',
  waiting_for_device: 'securityLabels.scanStatus.waitingForDevice',
  completed: 'securityRecommendationsPage.completed',
  failed: 'securitySecurityScanManager.failed',
  timed_out: 'securitySecurityScanManager.scanTimedOut',
  cancelled: 'securitySecurityScanManager.scanStatus.cancelled',
  expired: 'securitySecurityScanManager.scanStatus.expired',
};

/** Product names: the same in every language. */
const OS_NAMES: Record<string, string> = { windows: 'Windows', macos: 'macOS', darwin: 'macOS', linux: 'Linux' };

const normalize = (raw: string) => raw.trim().toLowerCase().replace(/[\s-]+/g, '_');

function sentenceCase(raw: string): string {
  const spaced = raw.trim().replace(/[_\s]+/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function label(keys: Record<string, string>, raw: Raw, t: Translate): string {
  if (!raw?.trim()) return t(/* i18n-dynamic */ UNKNOWN_KEY);
  const value = normalize(raw);
  return Object.hasOwn(keys, value) ? t(/* i18n-dynamic */ keys[value]!) : sentenceCase(raw);
}

export const severityLabel = (raw: Raw, t: Translate) => label(SEVERITY_KEYS, raw, t);
export const threatStatusLabel = (raw: Raw, t: Translate) => label(THREAT_STATUS_KEYS, raw, t);
export const threatCategoryLabel = (raw: Raw, t: Translate) => label(THREAT_CATEGORY_KEYS, raw, t);
export const recommendationStatusLabel = (raw: Raw, t: Translate) => label(RECOMMENDATION_STATUS_KEYS, raw, t);
/** `default_account`, `weak_password`, `stale_account`. */
export const adminIssueLabel = (raw: Raw, t: Translate) => label(ADMIN_ISSUE_KEYS, raw, t);
/** The factors of the security score; also the category of a recommendation. */
export const securityFactorLabel = (raw: Raw, t: Translate) => label(FACTOR_KEYS, raw, t);
/** `good`, `warning`, `critical`, `no_data`: how a factor of the score stands. */
export const scoreStatusLabel = (raw: Raw, t: Translate) => label(SCORE_STATUS_KEYS, raw, t);
export const trendLabel = (raw: Raw, t: Translate) => label(TREND_KEYS, raw, t);
export const scanTypeLabel = (raw: Raw, t: Translate) => label(SCAN_TYPE_KEYS, raw, t);
/** `waiting_for_device` stands for a running scan whose command was not delivered yet. */
export const scanStatusLabel = (raw: Raw, t: Translate) => label(SCAN_STATUS_KEYS, raw, t);

export function osLabel(raw: Raw, t: Translate): string {
  if (!raw?.trim()) return t(/* i18n-dynamic */ UNKNOWN_KEY);
  const value = normalize(raw);
  return Object.hasOwn(OS_NAMES, value) ? OS_NAMES[value]! : raw;
}
