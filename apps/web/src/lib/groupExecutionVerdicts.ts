import { useCallback, useEffect, useReducer, useRef } from 'react';
import {
  MAX_GROUP_EXECUTION_VERDICT_IDS,
  type GroupExecutionRefusalReason,
  type GroupExecutionSource,
  type GroupExecutionSummary,
  type GroupExecutionVerdict,
} from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import { fetchWithAuth } from '../stores/auth';

// What an execution feature does with a chosen device group, as the server
// decides it (`POST /groups/execution-verdicts`). Target pickers word this; they
// do not judge a group's rule themselves.

const SOURCES: readonly GroupExecutionSource[] = ['members', 'admissions', 'refused'];
const REASONS: readonly GroupExecutionRefusalReason[] = [
  'refused_fields', 'unavailable', 'cycle', 'limit', 'unexplained_members', 'unreadable_rules',
];

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** A group's summary as the API sends it; null when it is not one. */
export function parseGroupExecution(raw: unknown): GroupExecutionSummary | null {
  if (!isRecord(raw)) return null;
  const { source, reason, fields, causeGroupId, memberCount, admitted, proposed, removalProposed } = raw;
  if (!SOURCES.includes(source as GroupExecutionSource) || typeof memberCount !== 'number') return null;
  return {
    source: source as GroupExecutionSource,
    ...(REASONS.includes(reason as GroupExecutionRefusalReason) ? { reason: reason as GroupExecutionRefusalReason } : {}),
    ...(isStringList(fields) ? { fields } : {}),
    ...(typeof causeGroupId === 'string' ? { causeGroupId } : {}),
    memberCount,
    ...(typeof admitted === 'number' ? { admitted } : {}),
    ...(typeof proposed === 'number' ? { proposed } : {}),
    ...(typeof removalProposed === 'number' ? { removalProposed } : {}),
  };
}

/**
 * The `warnings` a target save answers with (a chosen group runs on no device
 * until its rule changes). Empty when the field is absent, as from an API
 * that does not send it.
 */
export function parseGroupTargetWarnings(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.warnings)) return [];
  return body.warnings.filter((warning): warning is string => typeof warning === 'string' && warning.length > 0);
}

export function parseGroupVerdicts(body: unknown): GroupExecutionVerdict[] {
  if (!isRecord(body) || !Array.isArray(body.data)) return [];
  return body.data.flatMap((raw: unknown) => {
    if (!isRecord(raw) || typeof raw.groupId !== 'string') return [];
    const execution = parseGroupExecution(raw.execution);
    if (!execution) return [];
    const effect = raw.policyEffect;
    const policyEffect = isRecord(effect) && isStringList(effect.skips) && isStringList(effect.applies)
      ? { skips: effect.skips, applies: effect.applies }
      : undefined;
    return [{ groupId: raw.groupId, execution, ...(policyEffect ? { policyEffect } : {}) }];
  });
}

/**
 * Why a group's definition is broken and what fixes it. `viaReference`: a group
 * its rules reference decided; undefined when the answer names no deciding group
 * (one the caller cannot read), which only happens with `unavailable`.
 */
export function brokenGroupReason(reason: GroupExecutionRefusalReason | undefined, viaReference: boolean | undefined): string {
  switch (reason) {
    case 'unavailable':
      if (viaReference === undefined) return i18n.t('common:filters.groupExecution.reasons.unavailableUnnamed');
      return viaReference ? i18n.t('common:filters.groupExecution.reasons.unavailableReferenced') : i18n.t('common:filters.groupExecution.reasons.unavailable');
    case 'cycle':
      return i18n.t('common:filters.groupExecution.reasons.cycle');
    case 'limit':
      return i18n.t('common:filters.groupExecution.reasons.limit');
    case 'unexplained_members':
      return viaReference ? i18n.t('common:filters.groupExecution.reasons.unexplainedMembersReferenced') : i18n.t('common:filters.groupExecution.reasons.unexplainedMembers');
    case 'unreadable_rules':
      return viaReference ? i18n.t('common:filters.groupExecution.reasons.unreadableRulesReferenced') : i18n.t('common:filters.groupExecution.reasons.unreadableRules');
    default:
      return '';
  }
}

export interface GroupExecutionVerdicts {
  /** The answer for a chosen group; undefined while it loads and when the request failed. */
  verdictFor: (groupId: string) => GroupExecutionVerdict | undefined;
  /** A chosen group's answer is still on its way. */
  pending: boolean;
  /** Asks for the groups not yet answered and resolves with what is known. Never rejects. */
  load: (groupIds: readonly string[]) => Promise<Map<string, GroupExecutionVerdict>>;
}

/**
 * Verdicts for the groups chosen in a picker, asked once per group and kept for
 * the life of the component (the dialog). A failed request leaves its groups
 * without an answer, so nothing is shown and saving is not held up; they are
 * asked again when the selection changes.
 */
export function useGroupExecutionVerdicts(
  groupIds: readonly string[],
  { enabled = true, policyId }: { enabled?: boolean; policyId?: string | null } = {},
): GroupExecutionVerdicts {
  const answers = useRef(new Map<string, GroupExecutionVerdict>());
  const inFlight = useRef(new Map<string, Promise<void>>());
  const failed = useRef(new Set<string>());
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const keyOf = useCallback((id: string) => `${policyId ?? ''}:${id}`, [policyId]);

  const load = useCallback(async (ids: readonly string[]) => {
    const missing = [...new Set(ids)].filter((id) => !answers.current.has(keyOf(id)) && !inFlight.current.has(keyOf(id)));
    for (let i = 0; i < missing.length; i += MAX_GROUP_EXECUTION_VERDICT_IDS) {
      const chunk = missing.slice(i, i + MAX_GROUP_EXECUTION_VERDICT_IDS);
      chunk.forEach((id) => failed.current.delete(keyOf(id)));
      const request = (async () => {
        try {
          // runaction-exempt: a read sent as POST for its id list; the picker shows nothing when it fails.
          const response = await fetchWithAuth('/groups/execution-verdicts', {
            method: 'POST',
            body: JSON.stringify({ groupIds: chunk, ...(policyId ? { policyId } : {}) }),
            // The groups name their own owners; the header's organization must not narrow the answer.
            skipOrgIdInjection: true,
          });
          if (!response.ok) {
            console.warn('[groupExecutionVerdicts] the verdicts were not answered:', response.status);
            return;
          }
          for (const verdict of parseGroupVerdicts(await response.json())) {
            answers.current.set(keyOf(verdict.groupId), verdict);
          }
        } catch (err) {
          console.warn('[groupExecutionVerdicts] could not read the verdicts:', err);
        }
      })().then(() => {
        chunk.forEach((id) => {
          inFlight.current.delete(keyOf(id));
          if (!answers.current.has(keyOf(id))) failed.current.add(keyOf(id));
        });
        rerender();
      });
      chunk.forEach((id) => inFlight.current.set(keyOf(id), request));
    }
    // A group asked again after a failure counts as pending from here on.
    if (missing.length > 0) rerender();
    await Promise.all(ids.map((id) => inFlight.current.get(keyOf(id))));
    const known = new Map<string, GroupExecutionVerdict>();
    for (const id of ids) {
      const verdict = answers.current.get(keyOf(id));
      if (verdict) known.set(id, verdict);
    }
    return known;
  }, [keyOf, policyId]);

  const idsKey = groupIds.join(',');
  useEffect(() => {
    if (enabled && idsKey) void load(idsKey.split(','));
  }, [enabled, idsKey, load]);

  const verdictFor = (id: string) => (enabled ? answers.current.get(keyOf(id)) : undefined);
  const pending = enabled && groupIds.some((id) => !answers.current.has(keyOf(id)) && !failed.current.has(keyOf(id)));

  return { verdictFor, pending, load };
}
