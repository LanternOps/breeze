import type { WispEntityKind } from '@breeze/shared';
import { i18n } from '@/lib/i18n';

/** Where the page of each kind keeps the words for its statuses; an item reads here as it does there. */
const STATUS_WORDS: Partial<Record<WispEntityKind, string>> = {
  ticket: 'tickets:ticketsPage.status',
  quote: 'billing:quotes.status',
  invoice: 'billing:invoice.status',
  contract: 'billing:contracts.shared.status',
  device: 'devices:deviceList.statuses.full',
  organization: 'settings:organizationsPage.status',
  alert: 'alerts:alertList.statusLabel',
  run: 'settings:aiAgentsPage.runs.statuses',
  task: 'aiOperator:taskState',
  user: 'settings:userList.status',
};

/** The status of a linkable item in the reader's language; one without a word stays as the server sent it. */
export function wispLinkStatusLabel(t: (key: string) => string, kind: WispEntityKind, status: string | null): string | null {
  const words = STATUS_WORDS[kind];
  if (!status || !words) return status;
  // `handed_off` is the one status whose key is written differently.
  const key = `${words}.${kind === 'task' && status === 'handed_off' ? 'handedOff' : status}`;
  return i18n.exists(key) ? t(/* i18n-dynamic */ key) : status;
}
