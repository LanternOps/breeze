import { fetchWithAuth } from '../../stores/auth';

export type ContactOption = { id: string; name: string | null; email: string };

const PAGE = 100; // the most the route answers at once
export const MAX_ORG_CONTACTS = 1000;

export type OrgContactsRead<C> = {
  contacts: C[];
  /** `limit`: there are more than are read here. `failed`: a page could not be read; `contacts` are those before it. */
  end: 'all' | 'limit' | 'failed';
};

/** The contacts of an organization that have an email address, page after page. */
export async function readOrgContacts<C extends ContactOption = ContactOption>(orgId: string): Promise<OrgContactsRead<C>> {
  const byId = new Map<string, C>();
  const read = (end: OrgContactsRead<C>['end']) => ({ contacts: [...byId.values()].filter(({ email }) => Boolean(email)), end });
  try {
    for (let page = 1; page * PAGE <= MAX_ORG_CONTACTS; page++) {
      const response = await fetchWithAuth(
        `/orgs/organizations/${encodeURIComponent(orgId)}/contacts?limit=${PAGE}${page > 1 ? `&page=${page}` : ''}`,
        { orgIdOverride: orgId },
      );
      if (!response.ok) throw new Error(`contacts answered ${response.status}`);
      const { data, pagination } = ((await response.json()) ?? {}) as { data?: C[]; pagination?: { total?: number } };
      // A body without a list is a failure, not an empty organization.
      if (!Array.isArray(data)) throw new Error('the contacts answer has no list');
      for (const contact of data) byId.set(contact.id, contact);
      if (data.length < PAGE || page * PAGE >= (pagination?.total ?? Infinity)) return read('all');
    }
    return read('limit');
  } catch (err) {
    console.warn('[reports] could not read the contacts of an organization', err);
    return read('failed');
  }
}
