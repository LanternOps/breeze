// What the three EDR lists show of a finding, whichever provider it is from.
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../lib/utils';
import { formatDateTime } from '../../../lib/dateTimeFormat';
import { useOrgStore } from '../../../stores/orgStore';
import { SEVERITY_CHIP } from '../../shared/chipTones';
import { DeviceCell } from '../../shared/list';
import { MissingValue } from '../../shared/states';
import { severityLabel, threatStatusLabel } from '../securityLabels';

export interface Finding {
  id: string;
  orgId: string | null | undefined;
  name: string;
  /** Beside the name: the integration is gone. */
  marker?: ReactNode;
  deviceId: string | null;
  /** '' when the provider named no device. */
  deviceLabel: string;
  hostname: string | null;
  /** Beside a device that Breeze no longer has. */
  deviceMarker?: ReactNode;
  severity: string | null;
  status: string;
  at: string | null;
  /** The column that only this provider's list has. */
  extra?: ReactNode;
  /** For the details: short values, an empty one is left out. */
  facts: Array<{ label: string; value: ReactNode }>;
  /** For the details: what the provider wrote about it. */
  texts?: Array<{ label: string; text: string | null }>;
}

const STATUS_CHIP: Record<string, string> = {
  active: 'bg-destructive/15 text-destructive-ink border-destructive/30',
  open: 'bg-destructive/15 text-destructive-ink border-destructive/30',
  in_progress: 'bg-primary/15 text-primary-ink border-primary/30',
  quarantined: 'bg-warning/15 text-warning-ink border-warning/40',
  mitigated: 'bg-warning/15 text-warning-ink border-warning/40',
  resolved: 'bg-success/15 text-success-ink border-success/40',
};
const NEUTRAL = 'bg-muted text-muted-foreground border-border';
const chipOf = (chips: Readonly<Record<string, string>>, value: string | null): string => {
  const key = (value ?? '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(chips, key) ? chips[key]! : NEUTRAL;
};
const CHIP = 'inline-flex rounded-full border px-2.5 py-1 text-xs font-semibold';

export function SeverityChip({ value }: { value: string | null }) {
  const { t } = useTranslation('security');
  return <span className={cn(CHIP, chipOf(SEVERITY_CHIP, value))}>{severityLabel(value, t)}</span>;
}

export function StatusChip({ value }: { value: string }) {
  const { t } = useTranslation('security');
  return <span className={cn(CHIP, chipOf(STATUS_CHIP, value))}>{threatStatusLabel(value, t)}</span>;
}

export function When({ value }: { value: string | null | undefined }) {
  return <>{formatDateTime(value, { fallback: '' }) || <MissingValue reason="notReported" />}</>;
}

/** The device as a link, and whose it is while all organizations are in view. */
export function FindingDevice({ finding, className }: { finding: Finding; className?: string }) {
  const orgName = useOrgStore((s) => s.organizations.find((org) => org.id === finding.orgId)?.name);
  if (finding.deviceId) {
    return (
      <DeviceCell
        device={{ id: finding.deviceId, name: finding.deviceLabel, hostname: finding.hostname, orgId: finding.orgId, orgName }}
        className={className}
      />
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span>{finding.deviceLabel || <MissingValue reason="notReported" />}</span>
      {finding.deviceMarker}
    </span>
  );
}

/** The names in a provider's list of techniques, which can hold texts or objects with a name. */
export function namesIn(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const names = value.flatMap((entry: unknown) => {
    const name = typeof entry === 'string' ? entry : (entry as { name?: unknown } | null)?.name;
    return typeof name === 'string' && name ? [name] : [];
  });
  return names.length > 0 ? [...new Set(names)].join(', ') : null;
}

/** In place of "Promote to incident", which the server would refuse, and of a link that could open another finding's incident. */
export function UnsureIncident({ testId }: { testId: string }) {
  const { t } = useTranslation('security');
  return <span className="text-xs text-muted-foreground" data-testid={testId}>{t('edrFindings.incidentUnsure')}</span>;
}
