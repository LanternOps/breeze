import { useEffect, useState } from 'react';
import { fetchWithAuth } from '../../../stores/auth';

/** What a channel of a policy or a routing rule is that the list of channels does not hold: live elsewhere (by its name), gone, or not known. */
export type UnlistedChannel = { name: string } | 'deleted' | 'unknown';

/**
 * The names of channels that the list does not hold: a policy or a routing rule of the whole
 * partner can send through the channel of one organization, which the view of
 * all organizations does not list. Whatever cannot be read is not known. That a
 * channel is deleted only the answer about the policy or the rule says (`missingChannelIds`):
 * a channel that exists and is out of reach answers 404 as well.
 */
export function useUnlistedChannels(ids: string[]): (id: string) => Exclude<UnlistedChannel, 'deleted'> {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const key = [...new Set(ids)].sort().join(',');
  useEffect(() => {
    if (!key) return;
    let active = true;
    const read = async (id: string): Promise<Array<[string, string]>> => {
      try {
        const response = await fetchWithAuth(`/alerts/channels/${encodeURIComponent(id)}`);
        const channel = response.ok ? await response.json() as { name?: unknown } : null;
        return typeof channel?.name === 'string' ? [[id, channel.name]] : [];
      } catch (err) {
        console.error('[delivery] a channel that is not in the list could not be read', err);
        return [];
      }
    };
    void Promise.all(key.split(',').map(read)).then((entries) => { if (active) setNames(new Map(entries.flat())); });
    return () => { active = false; };
  }, [key]);
  return (id) => {
    const name = names.get(id);
    return name === undefined ? 'unknown' : { name };
  };
}
