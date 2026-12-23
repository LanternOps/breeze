import { listContracts, type ContractSummary } from './api/contracts';

const PAGE_SIZE = 100;
const MAX_PAGES = 100;

/**
 * Every contract of an organization, for a choice that must hold them all. The
 * list answers one page at a time and does not say that there are more, so this
 * walks it to the end. A page that fails, or a walk that does not advance, is an
 * error (with the HTTP status when there is one): never a list that is silently cut.
 */
export async function listAllContracts(orgId: string): Promise<ContractSummary[]> {
  const all = new Map<string, ContractSummary>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const res = await listContracts({ orgId, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    if (!res.ok) throw Object.assign(new Error(`contracts: HTTP ${res.status}`), { status: res.status });
    const body = (await res.json().catch(() => null)) as { data?: ContractSummary[] } | null;
    if (!Array.isArray(body?.data)) throw new Error('contracts: the answer holds no list');
    const before = all.size;
    for (const contract of body.data) all.set(contract.id, contract);
    if (body.data.length < PAGE_SIZE) return [...all.values()];
    if (all.size === before) throw new Error('contracts: the list does not advance');
    cursor = body.data[body.data.length - 1]!.id;
  }
  throw new Error('contracts: the list is too long to read whole');
}
