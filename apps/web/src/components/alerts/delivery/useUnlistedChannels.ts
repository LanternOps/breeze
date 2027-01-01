import { useEffect, useState } from 'react';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';

/** What a step's channel is that the list of channels does not hold: live elsewhere (by its name), gone, or not known. */
export type UnlistedChannel = { name: string } | 'deleted' | 'unknown';

/**
 * The view of all organizations lists the channels of the whole partner only,
 * and a policy of the whole partner can also send through the channel of one
 * organization. So each such `id` is asked for before it is called deleted:
 * the answer 404 means so only for a person who reaches every organization.
 */
export function useUnlistedChannels(ids: string[]): (id: string) => UnlistedChannel {
  const reachesAll = useAuthStore((s) => s.user?.canManagePartnerWide ?? true);
  const [known, setKnown] = useState<ReadonlyMap<string, UnlistedChannel>>(new Map());
  const key = [...new Set(ids)].sort().join(',');
  useEffect(() => {
    if (!key) return;
    let active = true;
    const read = async (id: string): Promise<UnlistedChannel> => {
      try {
        const response = await fetchWithAuth(`/alerts/channels/${encodeURIComponent(id)}`);
        if (response.status === 404) return reachesAll ? 'deleted' : 'unknown';
        const channel = response.ok ? await response.json() as { name?: unknown } : null;
        return typeof channel?.name === 'string' ? { name: channel.name } : 'unknown';
      } catch (err) {
        console.error('[delivery] a channel of a policy could not be read', err);
        return 'unknown';
      }
    };
    void Promise.all(key.split(',').map(async (id) => [id, await read(id)] as const))
      .then((entries) => { if (active) setKnown(new Map(entries)); });
    return () => { active = false; };
  }, [key, reachesAll]);
  return (id) => known.get(id) ?? 'unknown';
}
