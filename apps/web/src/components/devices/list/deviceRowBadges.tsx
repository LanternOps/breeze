// The row badges of the shared device list (#13863), carried over from the old
// Devices list (`DeviceList.tsx` status, agent version, Assist version and
// reliability cells): same conditions, same wording and locale keys, same test
// ids. They read the agent-only badge fields of `DeviceSummary`; network and
// manual rows have none, so they draw nothing.
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { isAgentUpdateStuck } from '@breeze/shared';

import { formatDateTime } from '@/lib/dateTimeFormat';
import { helperInstallIssueKey, helperInstalledDespiteIssue } from '../promptRenderer';
import type { DeviceSummary } from '@breeze/shared';
import { CHIP_TONE } from '../../shared/chipTones';

type Row = DeviceSummary;

const PILL =
  `inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium ${CHIP_TONE.warning}`;
const MUTED_PILL =
  'inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium bg-muted text-muted-foreground border-muted';
const INLINE_BADGE = 'ml-1.5 rounded bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning-ink';

const isAgent = (row: Row) => row.class === 'agent';

/** Tooltip copy follows the reason; `edition_unconfirmed` and unknown reasons keep the edition copy. */
function withheldTooltip(t: TFunction, reason: string | null | undefined): string {
  switch (reason) {
    case 'os_below_minimum':
      return t('devices:deviceList.updateWithheldTooltipOs');
    case 'os_version_unknown':
      return t('devices:deviceList.updateWithheldTooltipOsUnknown');
    default:
      return t('devices:deviceList.updateWithheldTooltip');
  }
}

/** Static keys per known code (#6925, #10183, #10185); a code from a newer agent falls back. */
function helperIssueTooltip(t: TFunction, issue: string): string {
  switch (helperInstallIssueKey(issue)) {
    case 'awaitingServerOffer':
      return t('devices:deviceList.helperInstallIssueTooltip.awaitingServerOffer');
    case 'installAbandoned':
      return t('devices:deviceList.helperInstallIssueTooltip.installAbandoned');
    case 'webview2Outdated':
      return t('devices:deviceList.helperInstallIssueTooltip.webview2Outdated');
    case 'crashLoop':
      return t('devices:deviceList.helperInstallIssueTooltip.crashLoop');
    case 'unmanagedInstall':
      return t('devices:deviceList.helperInstallIssueTooltip.unmanagedInstall');
    case 'noDesktopSession':
      return t('devices:deviceList.helperInstallIssueTooltip.noDesktopSession');
    default:
      return t('devices:deviceList.helperInstallIssueTooltip.unknown');
  }
}

/** Assist on disk but not run by the agent (#10183, #10185) is not "Not installed". */
function helperIssueLabel(t: TFunction, issue: string): string {
  return helperInstalledDespiteIssue(issue)
    ? t('devices:deviceList.helperUnavailable')
    : t('devices:deviceList.helperNotInstalled');
}

/** #8868: closed-enum kind; an unknown kind from a newer API gets the generic label. */
function controlPlaneBlockLabel(t: TFunction, kind: string): string {
  return kind === 'untrusted_certificate'
    ? t('devices:deviceList.controlPlaneBlockBadgeCertificate')
    : t('devices:deviceList.controlPlaneBlockBadge');
}

function updateStuck(row: Row): boolean {
  return isAgentUpdateStuck({
    targetVersion: row.updateAttemptTargetVersion,
    startedAt: row.updateAttemptStartedAt,
    lastAttemptAt: row.updateAttemptLastAt,
  });
}

/**
 * The main agent has wedged while the box is alive (#800, #851): the server
 * marked it silent and the watchdog still reports in.
 */
function agentSilent(row: Row): boolean {
  return Boolean(row.mainAgentSilentSince) && row.watchdogStatus !== 'offline';
}

function formatSilentDuration(silentSince: string): string {
  const minutes = Math.max(1, Math.floor((Date.now() - new Date(silentSince).getTime()) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

interface Secondary {
  key: string;
  label: string;
  node: ReactNode;
}

/**
 * #8407: the conditions a tech must act on, most severe first: update stuck >
 * agent silent > possible duplicate > Assist install issue > control-plane
 * block > updates withheld. The status cell shows the first inline and folds
 * the rest into a "+N" chip.
 */
function secondaryConditions(t: TFunction, row: Row): Secondary[] {
  if (!isAgent(row)) return [];
  const out: Secondary[] = [];
  if (updateStuck(row)) {
    out.push({
      key: 'stuck',
      label: t('devices:deviceList.updateStuck'),
      node: (
        <span
          data-testid={`device-${row.id}-status-update-stuck`}
          title={t('devices:deviceList.updateStuckTooltip', { target: row.updateAttemptTargetVersion })}
          className={PILL}
        >
          {t('devices:deviceList.updateStuck')}
        </span>
      ),
    });
  }
  if (agentSilent(row)) {
    const duration = formatSilentDuration(row.mainAgentSilentSince!);
    out.push({
      key: 'agent-silent',
      label: t('devices:deviceList.agentSilent'),
      node: (
        <span
          data-testid={`device-${row.id}-agent-silent-badge`}
          title={`Main agent has been silent for ${duration}. Watchdog is still reporting in, so the box is alive but the agent has wedged.`}
          className={PILL}
        >
          {t('devices:deviceList.agentSilent')} {duration}
        </span>
      ),
    });
  }
  // Collision enrollment (#2764): kept on an offline row, the duplicate still needs a decision.
  if (row.possibleReplacementOfDeviceId) {
    out.push({
      key: 'duplicate',
      label: t('devices:deviceList.possibleDuplicate'),
      node: (
        <span
          data-testid={`device-${row.id}-possible-duplicate-badge`}
          title={t('devices:deviceList.possibleDuplicateTitle')}
          className={PILL}
        >
          {t('devices:deviceList.possibleDuplicate')}
        </span>
      ),
    });
  }
  if (row.helperInstallIssue) {
    const label = helperIssueLabel(t, row.helperInstallIssue);
    out.push({
      key: 'helper',
      label,
      node: (
        <span
          data-testid={`device-${row.id}-status-helper-install-issue`}
          title={helperIssueTooltip(t, row.helperInstallIssue)}
          className={PILL}
        >
          {label}
        </span>
      ),
    });
  }
  if (row.controlPlaneBlockKind) {
    const lastKnownAt = row.controlPlaneBlockLastKnownAt ?? null;
    const label = controlPlaneBlockLabel(t, row.controlPlaneBlockKind);
    out.push({
      key: 'cpblock',
      label,
      node: (
        <span
          data-testid={`device-${row.id}-status-control-plane-block`}
          data-last-known={lastKnownAt ? 'true' : undefined}
          title={
            lastKnownAt
              ? t('devices:deviceList.controlPlaneBlockLastKnownTooltip', {
                  time: formatDateTime(lastKnownAt, { dateStyle: 'medium', timeStyle: 'short' }),
                })
              : undefined
          }
          className={lastKnownAt ? MUTED_PILL : PILL}
        >
          {label}
        </span>
      ),
    });
  }
  if (row.updateOfferWithheldReason) {
    out.push({
      key: 'withheld',
      label: t('devices:deviceList.updateWithheld'),
      node: (
        <span
          data-testid={`device-${row.id}-status-update-withheld`}
          title={withheldTooltip(t, row.updateOfferWithheldReason)}
          className={PILL}
        >
          {t('devices:deviceList.updateWithheld')}
        </span>
      ),
    });
  }
  return out;
}

/** The status cell's secondary pills: the most severe inline, the rest behind "+N". */
export function StatusBadges({ t, row }: { t: TFunction; row: Row }): ReactNode {
  const [top, ...rest] = secondaryConditions(t, row);
  if (!top) return null;
  return (
    <>
      <span className="contents">{top.node}</span>
      {rest.length > 0 && (
        // A native title for sighted users (a positioned popover would be clipped
        // by the table's horizontal scroll); the folded pills stay in the DOM,
        // visually hidden, so screen readers and test ids still reach them.
        <span
          data-testid={`device-${row.id}-status-overflow`}
          title={rest.map((s) => s.label).join(', ')}
          className="inline-flex items-center whitespace-nowrap rounded-full border px-1.5 py-0.5 text-xs font-medium text-muted-foreground bg-muted/40 cursor-default"
        >
          <span aria-hidden="true">+{rest.length}</span>
          <span className="sr-only">
            {rest.map((s) => (
              <span key={s.key} className="contents">
                {s.node}
              </span>
            ))}
          </span>
        </span>
      )}
    </>
  );
}

/** The agent version cell's badges: update offers withheld (#6449) and a stuck update (#4073). */
export function AgentVersionBadges({ t, row }: { t: TFunction; row: Row }): ReactNode {
  if (!isAgent(row)) return null;
  return (
    <>
      {row.updateOfferWithheldReason && (
        <span
          data-testid={`device-${row.id}-update-withheld`}
          title={withheldTooltip(t, row.updateOfferWithheldReason)}
          className={INLINE_BADGE}
        >
          {t('devices:deviceList.updateWithheld')}
        </span>
      )}
      {updateStuck(row) && (
        <span
          data-testid={`device-${row.id}-update-stuck`}
          title={t('devices:deviceList.updateStuckTooltip', { target: row.updateAttemptTargetVersion })}
          className={INLINE_BADGE}
        >
          {t('devices:deviceList.updateStuck')}
        </span>
      )}
    </>
  );
}

/** The Assist version cell's badge (#6925): enabled but not installed, or installed but not run. */
export function HelperVersionBadge({ t, row }: { t: TFunction; row: Row }): ReactNode {
  if (!isAgent(row) || !row.helperInstallIssue) return null;
  return (
    <span
      data-testid={`device-${row.id}-helper-install-issue`}
      title={helperIssueTooltip(t, row.helperInstallIssue)}
      className={INLINE_BADGE}
    >
      {helperIssueLabel(t, row.helperInstallIssue)}
    </span>
  );
}

const TREND_GLYPH: Record<string, { glyph: string; key: string }> = {
  improving: { glyph: '↑', key: 'devices:deviceList.improving' },
  stable: { glyph: '→', key: 'devices:deviceList.stable' },
  degrading: { glyph: '↓', key: 'devices:deviceList.degrading' },
};

/**
 * The reliability badge's trend and provisional state (#1720, #5876). A
 * provisional score is muted and has no trend: a glyph labelled "Stable" would
 * contradict the provisional title.
 */
export function reliabilityPresentation(
  t: TFunction,
  row: Row,
  score: number,
): { provisional: boolean; title: string; trend: { glyph: string; label: string } | null } {
  const provisional = row.reliabilityProvisional === true;
  const known = row.reliabilityTrend ? TREND_GLYPH[row.reliabilityTrend] : undefined;
  const trend = known && !provisional ? { glyph: known.glyph, label: t(/* i18n-dynamic */ known.key) } : null;
  const title = provisional
    ? `Reliability ${score}/100 · provisional (recent fix or reimage)`
    : trend
      ? `Reliability ${score}/100 · ${trend.label}`
      : `Reliability ${score}/100`;
  return { provisional, title, trend };
}
