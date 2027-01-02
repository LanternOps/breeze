import { CHIP_TONE, SEVERITY_CHIP } from '../shared/chipTones';

export const DETECTION_CLASSES = [
  { value: 'credential', label: 'Credentials' },
  { value: 'pci', label: 'PCI' },
  { value: 'phi', label: 'PHI' },
  { value: 'pii', label: 'PII' },
  { value: 'financial', label: 'Financial' },
] as const;

/** Display label for a finding data-type key ("pci" → "PCI"). Unknown keys pass through. */
export function dataTypeLabel(key: string): string {
  return DETECTION_CLASSES.find((c) => c.value === key)?.label ?? key;
}

export const RISK_LEVELS = ['critical', 'high', 'medium', 'low'] as const;

export const FINDING_STATUSES = ['open', 'remediated', 'accepted', 'false_positive'] as const;

export const SCAN_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;

export const REMEDIATION_ACTIONS = [
  { value: 'encrypt', destructive: true },
  { value: 'quarantine', destructive: true },
  { value: 'secure_delete', destructive: true },
  { value: 'accept_risk', destructive: false },
  { value: 'false_positive', destructive: false },
] as const;

export const RISK_COLORS: Record<string, string> = {
  critical: SEVERITY_CHIP.critical,
  high: SEVERITY_CHIP.high,
  medium: SEVERITY_CHIP.medium,
  low: SEVERITY_CHIP.low,
};

export const RISK_DOT_COLORS: Record<string, string> = {
  critical: 'bg-red-500',
  high: 'bg-orange-500',
  medium: 'bg-yellow-500',
  low: 'bg-blue-500',
};

export const RISK_CHART_COLORS: Record<string, string> = {
  critical: '#ef4444',
  high: '#f97316',
  medium: '#eab308',
  low: '#3b82f6',
};

/** A kind of data is not a state: each keeps the hue that it has in the chart. */
export const DATA_TYPE_COLORS: Record<string, string> = {
  credential: 'bg-red-500/15 text-red-700 border-red-500/40 dark:text-red-300',
  pci: 'bg-purple-500/15 text-purple-700 border-purple-500/40 dark:text-purple-300',
  phi: 'bg-teal-500/15 text-teal-800 border-teal-500/40 dark:text-teal-300',
  pii: 'bg-blue-500/15 text-blue-700 border-blue-500/40 dark:text-blue-300',
  financial: 'bg-amber-500/15 text-amber-800 border-amber-500/40 dark:text-amber-300',
};

export const DATA_TYPE_CHART_COLORS: Record<string, string> = {
  credential: '#ef4444',
  pci: '#a855f7',
  phi: '#14b8a6',
  pii: '#3b82f6',
  financial: '#f59e0b',
};

export const STATUS_COLORS: Record<string, string> = {
  open: CHIP_TONE.danger,
  remediated: CHIP_TONE.success,
  accepted: CHIP_TONE.warning,
  false_positive: CHIP_TONE.neutral,
};

export const SCAN_STATUS_COLORS: Record<string, string> = {
  queued: CHIP_TONE.info,
  running: CHIP_TONE.warning,
  completed: CHIP_TONE.success,
  failed: CHIP_TONE.danger,
  cancelled: CHIP_TONE.neutral,
};
