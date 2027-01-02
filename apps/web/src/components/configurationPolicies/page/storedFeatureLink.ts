import { fetchWithAuth } from '../../../stores/auth';
import type { FeatureLink, FeatureType } from '../featureTabs/types';

/** `refused`: the server answered, and this person may not read it. */
export type StoredLink = { kind: 'known'; link: FeatureLink | null } | { kind: 'refused' };

/** The stored link of one feature. Rejects while the read gets no answer. */
export async function readStoredLink(policyId: string, featureType: FeatureType): Promise<StoredLink> {
  const response = await fetchWithAuth(`/configuration-policies/${policyId}/features`);
  if (response.status >= 400 && response.status < 500) return { kind: 'refused' };
  if (!response.ok) throw new Error(`${response.status}`);
  const body = (await response.json()) as { data?: unknown } | null;
  if (!Array.isArray(body?.data)) throw new Error('not an API answer');
  return { kind: 'known', link: (body.data as FeatureLink[]).find((link) => link.featureType === featureType) ?? null };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Equal as JSON, whatever the order of the keys; an absent key is the same as null. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  if (isRecord(a) && isRecord(b)) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => sameValue(a[key], b[key]));
  }
  return (a ?? null) === (b ?? null);
}

/** Everything that was sent is stored. The server may add to it: defaults, ids, who agreed. */
function holds(stored: unknown, sent: unknown): boolean {
  if (sent === undefined) return true;
  if (Array.isArray(sent)) {
    return Array.isArray(stored) && stored.length === sent.length && sent.every((item, i) => holds(stored[i], item));
  }
  if (isRecord(sent)) return isRecord(stored) && Object.keys(sent).every((key) => holds(stored[key], sent[key]));
  return (stored ?? null) === sent;
}

export type SentLink = { featurePolicyId?: string | null; inlineSettings?: Record<string, unknown> | null };

const sameSettings = (a: FeatureLink, b: FeatureLink): boolean =>
  (a.featurePolicyId ?? null) === (b.featurePolicyId ?? null) && sameValue(a.inlineSettings, b.inlineSettings);

/** Written since `opened` was read, and with other settings. */
export function changedSince(opened: FeatureLink, stored: FeatureLink | null): boolean {
  if (!stored || stored.id !== opened.id) return true;
  if (opened.updatedAt && stored.updatedAt && opened.updatedAt === stored.updatedAt) return false;
  return !sameSettings(opened, stored);
}

/** True when the save `sent` is what is stored. `before`: the link it was to replace. */
export function wasStored(stored: FeatureLink, sent: SentLink, before: FeatureLink | null): boolean {
  if ('featurePolicyId' in sent && (sent.featurePolicyId ?? null) !== (stored.featurePolicyId ?? null)) return false;
  // Not written since: only settings that were the same already count.
  if (before?.updatedAt && before.updatedAt === stored.updatedAt) {
    return !sent.inlineSettings || sameValue(sent.inlineSettings, stored.inlineSettings);
  }
  return holds(stored.inlineSettings, sent.inlineSettings);
}
