import type { AiAgentSpendTodayDto } from '@breeze/shared';

type ShareKey = keyof AiAgentSpendTodayDto['byShare'];
const SHARE_KEYS: readonly ShareKey[] = ['verdict', 'alert_triage', 'assessment', 'other'];

const isCents = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function parseEntry(raw: unknown): AiAgentSpendTodayDto | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.orgId !== 'string' || typeof row.orgName !== 'string' || !isCents(row.totalCents)) return null;
  if (!row.byShare || typeof row.byShare !== 'object') return null;
  const shares = row.byShare as Record<string, unknown>;
  const byShare = { verdict: 0, alert_triage: 0, assessment: 0, other: 0 };
  for (const key of SHARE_KEYS) {
    const value = shares[key];
    if (value === undefined) continue;
    if (!isCents(value)) return null;
    byShare[key] = value;
  }
  return { orgId: row.orgId, orgName: row.orgName, totalCents: row.totalCents, byShare };
}

/**
 * #12950 — `AiAgentDto.spendToday` off the GET /ai/agents body. `undefined`
 * when the field is absent (an older API: show nothing); an entry that cannot
 * be read is dropped rather than shown as a wrong amount.
 */
export function parseSpendToday(raw: unknown): AiAgentSpendTodayDto[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed: AiAgentSpendTodayDto[] = [];
  for (const item of raw) {
    const entry = parseEntry(item);
    // A dropped entry would otherwise read as "nothing spent" with no trace.
    if (entry) parsed.push(entry);
    else console.warn('[AgentSpendToday] dropped a spendToday entry it could not read', item);
  }
  return parsed;
}
