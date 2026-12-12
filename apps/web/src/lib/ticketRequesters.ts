import { fetchWithAuth } from '../stores/auth';
import { contactsPage } from './api/callerVerification';

export interface TicketRequesterOption {
  id: string;
  name: string | null;
  email: string | null;
  phone?: string | null;
  contactId?: string;
}

export const contactRequesterValue = (id: string) => `contact:${id}`;

export function requesterLabel(requester: TicketRequesterOption): string {
  if (requester.name && requester.email) return `${requester.name} (${requester.email})`;
  return requester.name || requester.email || requester.phone || requester.id;
}

export async function loadTicketRequesters(orgId: string): Promise<TicketRequesterOption[]> {
  const portalUsers = async (): Promise<TicketRequesterOption[]> => {
    try {
      const response = await fetchWithAuth(`/tickets/requesters?orgId=${encodeURIComponent(orgId)}`);
      if (!response.ok) throw new Error(`Requester lookup failed (${response.status})`);
      const body = await response.json() as { data: TicketRequesterOption[] };
      if (!Array.isArray(body.data)) throw new Error('Requester response is missing its data list');
      return body.data;
    } catch (error) {
      console.warn('[ticket-requesters] Portal users unavailable', error);
      return [];
    }
  };
  const contacts = async (): Promise<TicketRequesterOption[]> => {
    const options: TicketRequesterOption[] = [];
    try {
      for (let page = 1; ; page += 1) {
        const result = await contactsPage(orgId, page);
        for (const contact of result.data) {
          options.push({ ...contact, id: contactRequesterValue(contact.id), contactId: contact.id });
        }
        if (result.data.length === 0 || options.length >= result.total) break;
      }
    } catch (error) {
      // Contact access is separately permission-gated; portal/manual choices remain usable.
      console.warn('[ticket-requesters] Organization contacts unavailable', error);
    }
    return options;
  };
  const [users, people] = await Promise.all([portalUsers(), contacts()]);
  return [...users, ...people];
}
