import { CONTAINMENT_POLICY_DEFAULTS, maintenanceInlineSettingsSchema } from '@breeze/shared';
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

/** Keys the server writes by itself, whatever was sent. */
const SERVER_KEYS = new Set(['itemKey', 'remediationScriptId', 'backupProfileId', 'consent']);

/** Everything that was sent is stored. The server may add to it: defaults, ids, who agreed; and it trims text. */
function holds(stored: unknown, sent: unknown): boolean {
  if (sent === undefined) return true;
  if (typeof sent === 'string' && typeof stored === 'string') return stored.trim() === sent.trim();
  if (Array.isArray(sent)) {
    return Array.isArray(stored) && stored.length === sent.length && sent.every((item, i) => holds(stored[i], item));
  }
  if (isRecord(sent)) {
    return (
      isRecord(stored) &&
      Object.keys(sent).every((key) => {
        if (SERVER_KEYS.has(key)) return true;
        // The server gives the triggers of an automation their ids.
        if (key === 'triggers' && Array.isArray(sent[key])) return holds(stored[key], withoutIds(sent[key]));
        return holds(stored[key], sent[key]);
      })
    );
  }
  return (stored ?? null) === sent;
}

const withoutIds = (items: unknown[]): unknown[] =>
  items.map((item) => (isRecord(item) ? { ...item, id: undefined } : item));

const isEmpty = (value: unknown): boolean =>
  (value ?? '') === '' || (typeof value === 'object' && Object.keys(value as object).length === 0);

/**
 * What the server stores for a key that its tab does not send. The other tabs
 * send every key that the server has a default for.
 */
const SERVER_DEFAULTS: Partial<Record<FeatureType, Record<string, unknown>>> = {
  maintenance: maintenanceInlineSettingsSchema.parse({}),
  backup: { backupMode: 'file' },
  containment: { ...CONTAINMENT_POLICY_DEFAULTS },
};

const addsNothing = (stored: Record<string, unknown>, sent: Record<string, unknown>, defaults: Record<string, unknown>): boolean =>
  Object.entries(stored).every(([key, value]) => {
    const own = sent[key];
    if (own === undefined) return SERVER_KEYS.has(key) || isEmpty(value) || (key in defaults && sameValue(value, defaults[key]));
    return !isRecord(value) || !isRecord(own) || addsNothing(value, own, {});
  });

/** Nothing else is set there either: a link that somebody else made can hold more than was sent. */
const holdsNothingElse = (stored: FeatureLink, sent: SentLink): boolean =>
  (stored.featurePolicyId ?? null) === (sent.featurePolicyId ?? null) &&
  addsNothing(stored.inlineSettings ?? {}, sent.inlineSettings ?? {}, SERVER_DEFAULTS[stored.featureType] ?? {});

export type SentLink = { featurePolicyId?: string | null; inlineSettings?: Record<string, unknown> | null };

const sameSettings = (a: FeatureLink, b: FeatureLink): boolean =>
  (a.featurePolicyId ?? null) === (b.featurePolicyId ?? null) && sameValue(a.inlineSettings, b.inlineSettings);

/** Written since `opened` was read, and with other settings. */
export function changedSince(opened: FeatureLink, stored: FeatureLink | null): boolean {
  if (!stored || stored.id !== opened.id) return true;
  if (opened.updatedAt && stored.updatedAt && opened.updatedAt === stored.updatedAt) return false;
  return !sameSettings(opened, stored);
}

/**
 * True when the save `sent` is what is stored. `before`: the link it was to
 * replace. `refused`: the save itself was refused, so the link can be somebody
 * else's, and counts only when it holds nothing that was not sent.
 */
export function wasStored(stored: FeatureLink, sent: SentLink, before: FeatureLink | null, refused = false): boolean {
  if (refused && !holdsNothingElse(stored, sent)) return false;
  if ('featurePolicyId' in sent && (sent.featurePolicyId ?? null) !== (stored.featurePolicyId ?? null)) return false;
  // Not written since: only settings that were the same already count.
  if (before?.updatedAt && before.updatedAt === stored.updatedAt) {
    return !sent.inlineSettings || sameValue(sent.inlineSettings, stored.inlineSettings);
  }
  return holds(stored.inlineSettings, sent.inlineSettings);
}

/**
 * The stored link with the person's own settings in it. The settings replace
 * the stored ones as a whole, so one they left empty stays empty; Monitors and
 * Remote access leave out what was not edited, and need the stored value.
 */
export function withKept(featureType: FeatureType, link: FeatureLink, kept: SentLink): FeatureLink {
  const mine = kept.inlineSettings;
  const partial = featureType === 'monitors' || featureType === 'remote_access';
  const inlineSettings = mine && partial ? { ...link.inlineSettings, ...mine } : (mine ?? link.inlineSettings);
  const featurePolicyId = 'featurePolicyId' in kept ? (kept.featurePolicyId ?? null) : link.featurePolicyId;
  // The Backup tab knows a profile by the key that the server adds on a read.
  const profile = featureType === 'backup' && featurePolicyId && mine && !mine.backupMode;
  return {
    ...link,
    inlineSettings: profile ? { ...inlineSettings, backupProfileId: featurePolicyId } : inlineSettings,
    featurePolicyId,
  };
}
