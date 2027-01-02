import { useEffect, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';

/** Which mailboxes bring the mail in. `any` = not known: the list was not read, or may not be. */
export type ConnectedMailboxKind = 'm365' | 'gmail' | 'both' | 'any';

/** Reads the connections only while `wanted`: an older API's config carries a count without the kind. */
export function useConnectedMailboxKind(wanted: boolean): ConnectedMailboxKind {
  const [kind, setKind] = useState<ConnectedMailboxKind>('any');
  useEffect(() => {
    if (!wanted) return;
    let gone = false;
    void (async () => {
      try {
        const res = await fetchWithAuth('/tickets/mailbox/connections');
        if (!res.ok) return;
        const body = (await res.json()) as { connections?: Array<{ provider?: string; status?: string }> };
        const connected = (body.connections ?? []).filter((c) => c.status === 'connected');
        // An older API sent no provider: those are Microsoft 365.
        const m365 = connected.some((c) => (c.provider ?? 'm365') === 'm365');
        const gmail = connected.some((c) => c.provider === 'gmail');
        if (!gone) setKind(m365 && gmail ? 'both' : m365 ? 'm365' : gmail ? 'gmail' : 'any');
      } catch {
        // The sentence without a name stays.
      }
    })();
    return () => { gone = true; };
  }, [wanted]);
  return kind;
}
