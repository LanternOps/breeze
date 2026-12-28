import type { ScriptRunGroupPreview, ScriptRunGroupPreviewGroup } from '@breeze/shared';

import { fetchWithAuth } from '../stores/auth';
import { parseGroupExecution } from './groupExecutionVerdicts';
import { runAction } from './runAction';

// What a script run on device groups takes now, as the server resolves it
// (`POST /scripts/group-target/preview`, and the body of a refused run). The
// page shows these numbers and sends them back with the run.

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function parseList<T>(raw: unknown, parse: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(raw)) return null;
  const items = raw.map(parse);
  return items.some((item) => item === null) ? null : (items as T[]);
}

const parseGroup = (raw: unknown): ScriptRunGroupPreviewGroup | null => {
  if (!isRecord(raw) || typeof raw.groupId !== 'string' || !isCount(raw.count) || typeof raw.refused !== 'boolean') return null;
  const execution = parseGroupExecution(raw.execution);
  return execution && { groupId: raw.groupId, count: raw.count, refused: raw.refused, execution };
};

/** Null when any part is missing or malformed. */
export function parseScriptRunGroupPreview(raw: unknown): ScriptRunGroupPreview | null {
  if (!isRecord(raw)) return null;
  const { count, previewDigest, maxTargets, outsideSites } = raw;
  const groups = parseList(raw.groups, parseGroup);
  const organizations = parseList(raw.organizations, (org) =>
    isRecord(org) && typeof org.orgId === 'string' && isCount(org.count) ? { orgId: org.orgId, count: org.count } : null);
  const osTypes = parseList(raw.osTypes, (os) => (typeof os === 'string' ? os : null));
  if (!isCount(count) || !isCount(maxTargets) || !isCount(outsideSites) || !groups || !organizations || !osTypes) return null;
  if (previewDigest !== null && typeof previewDigest !== 'string') return null;
  return { count, previewDigest, maxTargets, groups, organizations, osTypes, outsideSites };
}

/** Whether a run on this preview can start: at least one device, and no more than one run takes. */
export const canRunPreview = (preview: ScriptRunGroupPreview): boolean => preview.count > 0 && preview.count <= preview.maxTargets;

/**
 * Asks the server what a run on these groups takes. It only reads, so every
 * failure is thrown (`ActionError`) for the caller to word, without a toast.
 */
export function readScriptRunGroupPreview(
  groupIds: string[],
  { errorFallback, friendly }: { errorFallback: string; friendly?: (code: string) => string | undefined },
): Promise<ScriptRunGroupPreview> {
  return runAction<ScriptRunGroupPreview>({
    request: () => fetchWithAuth('/scripts/group-target/preview', {
      method: 'POST',
      body: JSON.stringify({ target: { type: 'groups', groupIds } }),
    }),
    errorFallback,
    friendly,
    suppressErrorToast: () => true,
    parseSuccess: (body) => {
      const preview = parseScriptRunGroupPreview((body as { data?: unknown } | null)?.data);
      if (!preview) throw new Error('not a preview');
      return preview;
    },
  });
}
