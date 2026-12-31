import type { TFunction } from 'i18next';
import { formatDateTime as formatUserDateTime } from '@/lib/dateTimeFormat';
import type { AlertSubjectFields } from './AlertSubjectChip';
import type { AlertSeverity, AlertStatus } from './AlertList';

export type AlertItem = AlertSubjectFields & {
  id: string;
  title: string;
  severity: AlertSeverity;
  status: AlertStatus;
  device: string | null;
  triggeredAt?: string;
};

export type AlertGroup = {
  id: string;
  orgId?: string;
  rootCause: AlertItem;
  relatedCount: number;
  alerts: AlertItem[];
  correlationScore: number;
  noiseReductionPercent?: number;
  status?: AlertStatus | string;
  memberCount?: number;
  firstSeenAt?: string;
  lastSeenAt?: string;
};

export type RcaEvidenceItem = {
  id: string;
  source: string;
  type: string;
  timestamp: string;
  title: string;
  summary: string;
  severity?: string;
  metadata?: Record<string, unknown>;
};

type RcaCandidate = {
  summary: string;
  confidence: number;
  supportingEvidenceIds: string[];
};

type RcaSuggestedNextStep = {
  title: string;
  rationale: string;
  riskTier: 'low' | 'medium' | 'high';
  evidenceIds: string[];
};

export type RcaResult = {
  groupId: string;
  timeline: RcaEvidenceItem[];
  rootCauseCandidates: RcaCandidate[];
  suggestedNextSteps?: RcaSuggestedNextStep[];
  gaps: string[];
  scope: {
    orgId: string;
    deviceIds: string[];
    alertIds: string[];
    windowStart: string;
    windowEnd: string;
  };
};

export function formatPercent(value: number | undefined) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '0%';
  return `${Math.round(value)}%`;
}

export function formatGroupDateTime(t: TFunction, value: string | undefined) {
  const parsed = value ? new Date(value) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) return t('alerts:correlatedAlertGroups.unknown');
  return formatUserDateTime(parsed, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

/**
 * The words for a machine value the server sends. A value this version does not
 * know is shown as it came, without the underscores, rather than as a key.
 */
export function knownLabel(
  t: TFunction,
  group: 'evidenceSource' | 'evidenceKind' | 'memberRole' | 'riskTier',
  value: string,
) {
  return t(/* i18n-dynamic */ `alerts:correlatedAlertGroups.${group}.${value}`, { defaultValue: value.replace(/_/g, ' ') });
}

export function confidenceText(t: TFunction, confidence: number) {
  return t('alerts:correlatedAlertGroups.confidenceValue', { percent: formatPercent(confidence * 100) });
}

export function evidenceDomId(evidenceId: string) {
  return `rca-evidence-${evidenceId.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
}

function metadataRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function metadataRecordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map(metadataRecord).filter((item): item is Record<string, unknown> => Boolean(item));
}

function metadataString(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function metadataStringArray(record: Record<string, unknown>, key: string, maxItems = 4): string[] {
  const value = record[key];
  if (!Array.isArray(value)) return [];
  return value.map(metadataString).filter((item): item is string => Boolean(item)).slice(0, maxItems);
}

function metadataNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function compactDetail(value: string, maxLength = 140): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 3) return value.slice(0, maxLength);
  return `${value.slice(0, maxLength - 3)}...`;
}

function appendDetail(details: Array<{ label: string; value: string }>, label: string, value: string | null | undefined) {
  if (!value) return;
  details.push({ label, value: compactDetail(value) });
}

function formatEvidenceList(t: TFunction, values: string[]) {
  return values.map((value) => knownLabel(t, 'evidenceKind', value)).join(', ');
}

function formatMetadataConfidence(t: TFunction, value: number | null) {
  return value == null ? null : confidenceText(t, value);
}

function buildCorrelationMetadataDetails(t: TFunction, metadata: Record<string, unknown>) {
  const details: Array<{ label: string; value: string }> = [];
  const evidence = metadataStringArray(metadata, 'evidence', 5);
  const logRuleNames = metadataStringArray(metadata, 'logCorrelationRuleNames', 3);
  const logPatterns = metadataStringArray(metadata, 'logPatterns', 2);
  const logOccurrences = metadataNumber(metadata, 'logOccurrences');
  const logSeverity = metadataString(metadata.logSeverity);
  const flappingRuleIds = metadataStringArray(metadata, 'flappingRuleIds', 3);
  const flappingDeviceIds = metadataStringArray(metadata, 'flappingDeviceIds', 3);
  const sourceParts = [
    metadataString(metadata.ruleId) ? t('alerts:correlatedAlertGroups.part.rule', { value: metadataString(metadata.ruleId) }) : null,
    metadataString(metadata.templateId) ? t('alerts:correlatedAlertGroups.part.template', { value: metadataString(metadata.templateId) }) : null,
    metadataString(metadata.configPolicyId) && metadataString(metadata.configItemName)
      ? t('alerts:correlatedAlertGroups.part.config', { value: `${metadataString(metadata.configPolicyId)} / ${metadataString(metadata.configItemName)}` })
      : null,
  ].filter((item): item is string => Boolean(item));

  appendDetail(details, t('alerts:correlatedAlertGroups.detail.sharedEvidence'), evidence.length > 0 ? formatEvidenceList(t, evidence) : null);
  appendDetail(details, t('alerts:correlatedAlertGroups.detail.sourceMatch'), sourceParts.length > 0 ? sourceParts.join(', ') : null);

  const logParts = [
    logRuleNames.length > 0 ? t('alerts:correlatedAlertGroups.part.rules', { value: logRuleNames.join(', ') }) : null,
    logPatterns.length > 0 ? t('alerts:correlatedAlertGroups.part.patterns', { value: logPatterns.join(', ') }) : null,
    logOccurrences != null ? t('alerts:correlatedAlertGroups.part.occurrences', { count: logOccurrences }) : null,
    logSeverity ? t('alerts:correlatedAlertGroups.part.severity', { value: logSeverity }) : null,
  ].filter((item): item is string => Boolean(item));
  appendDetail(details, t('alerts:correlatedAlertGroups.detail.logCorrelation'), logParts.length > 0 ? logParts.join('; ') : null);

  if (metadata.flappingDetected === true) {
    const flappingParts = [
      flappingRuleIds.length > 0 ? t('alerts:correlatedAlertGroups.part.rules', { value: flappingRuleIds.join(', ') }) : null,
      flappingDeviceIds.length > 0 ? t('alerts:correlatedAlertGroups.part.devices', { value: flappingDeviceIds.join(', ') }) : null,
    ].filter((item): item is string => Boolean(item));
    appendDetail(details, t('alerts:correlatedAlertGroups.detail.flapping'), flappingParts.length > 0 ? flappingParts.join('; ') : t('alerts:correlatedAlertGroups.part.detected'));
  }

  return details;
}

function buildAlertMetadataDetails(t: TFunction, metadata: Record<string, unknown>) {
  const details: Array<{ label: string; value: string }> = [];
  const rule = metadataRecord(metadata.rule);
  const template = metadataRecord(metadata.template);
  const configSource = metadataRecord(metadata.configSource);
  const correlationMember = metadataRecord(metadata.correlationMember);
  const linkedLogCorrelations = metadataRecordArray(metadata.linkedLogCorrelations);

  appendDetail(details, t('alerts:correlatedAlertGroups.detail.alertRule'), metadataString(rule?.name));
  appendDetail(details, t('alerts:correlatedAlertGroups.detail.template'), metadataString(template?.name));

  if (configSource) {
    const configParts = [
      metadataString(configSource.configPolicyAlertRuleName),
      metadataString(configSource.configurationPolicyName),
      metadataString(configSource.itemName),
    ].filter((item): item is string => Boolean(item));
    appendDetail(details, t('alerts:correlatedAlertGroups.detail.configSource'), configParts.length > 0 ? configParts.join(' / ') : metadataString(configSource.configPolicyAlertRuleId));
  }

  if (linkedLogCorrelations.length > 0) {
    const logDetails = linkedLogCorrelations.slice(0, 2).map((correlation) => {
      const name = metadataString(correlation.ruleName) ?? metadataString(correlation.detectedPattern) ?? metadataString(correlation.rulePattern);
      const occurrences = metadataNumber(correlation, 'occurrences');
      return [name, occurrences != null ? t('alerts:correlatedAlertGroups.part.occurrences', { count: occurrences }) : null]
        .filter((item): item is string => Boolean(item))
        .join(' ');
    }).filter(Boolean);
    appendDetail(details, t('alerts:correlatedAlertGroups.detail.linkedLogs'), logDetails.length > 0 ? logDetails.join('; ') : null);
  }

  if (correlationMember) {
    const role = metadataString(correlationMember.role);
    const memberParts = [
      role ? knownLabel(t, 'memberRole', role) : null,
      formatMetadataConfidence(t, metadataNumber(correlationMember, 'confidence')),
    ].filter((item): item is string => Boolean(item));
    appendDetail(details, t('alerts:correlatedAlertGroups.detail.groupMember'), memberParts.length > 0 ? memberParts.join(', ') : null);
  }

  appendDetail(details, t('alerts:correlatedAlertGroups.detail.alertContext'), metadataString(metadata.contextSummary));
  return details;
}

export function evidenceMetadataDetails(t: TFunction, item: RcaEvidenceItem) {
  const metadata = metadataRecord(item.metadata);
  if (!metadata) return [];
  if (item.source === 'correlation') return buildCorrelationMetadataDetails(t, metadata).slice(0, 5);
  if (item.source === 'alert') return buildAlertMetadataDetails(t, metadata).slice(0, 5);
  return [];
}

export function buildRcaTicketNote(t: TFunction, group: AlertGroup, rca: RcaResult) {
  const lines = [
    t('alerts:correlatedAlertGroups.note.heading', { id: group.id }),
    t('alerts:correlatedAlertGroups.note.rootAlert', { title: group.rootCause.title }),
    t('alerts:correlatedAlertGroups.note.subject', {
      name: group.rootCause.subjectName || group.rootCause.device || group.rootCause.ownerLabel || '—',
    }),
    t('alerts:correlatedAlertGroups.note.window', {
      start: formatGroupDateTime(t, rca.scope.windowStart),
      end: formatGroupDateTime(t, rca.scope.windowEnd),
    }),
    '',
    t('alerts:correlatedAlertGroups.note.likelyCauses'),
  ];

  if (rca.rootCauseCandidates.length === 0) {
    lines.push(`- ${t('alerts:correlatedAlertGroups.noLikelyCauseCandidatesWereFound')}`);
  } else {
    for (const candidate of rca.rootCauseCandidates.slice(0, 3)) {
      lines.push(`- ${candidate.summary} (${confidenceText(t, candidate.confidence)})`);
    }
  }

  if (rca.suggestedNextSteps && rca.suggestedNextSteps.length > 0) {
    lines.push('', t('alerts:correlatedAlertGroups.note.nextSteps'));
    for (const step of rca.suggestedNextSteps.slice(0, 4)) {
      lines.push(`- ${step.title}: ${step.rationale} (${knownLabel(t, 'riskTier', step.riskTier)})`);
    }
  }

  if (rca.timeline.length > 0) {
    lines.push('', t('alerts:correlatedAlertGroups.note.evidence'));
    for (const item of rca.timeline.slice(0, 6)) {
      lines.push(`- ${item.title}: ${item.summary}`);
    }
  }

  if (rca.gaps.length > 0) {
    lines.push('', t('alerts:correlatedAlertGroups.note.gaps'));
    for (const gap of rca.gaps.slice(0, 3)) lines.push(`- ${gap}`);
  }

  return compactDetail(lines.join('\n'), 5000);
}
