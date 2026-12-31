/**
 * The full record of a manual asset, for its edit dialog (#14531). The list
 * summary leaves out fields the dialog edits (notes, purchase date, assigned
 * contact), and the dialog saves every field it shows, so opening it from a
 * row alone would clear them on save. There is no read of one manual asset,
 * so this narrows the list read to the row's organization, site and name and
 * picks the row by id.
 */
import { fetchWithAuth } from '../../../stores/auth';
import type { Device } from '../deviceTypes';

type ManualRowRef = Pick<Device, 'id' | 'orgId' | 'siteId' | 'hostname'>;

/** The route's page cap; a name shared by more manual assets in one site is not expected. */
const LIMIT = 1000;

export async function fetchManualAssetForEdit(
  row: ManualRowRef,
  fetcher: (url: string) => Promise<Response> = fetchWithAuth,
): Promise<Partial<Device> | null> {
  const params = new URLSearchParams({ orgId: row.orgId, search: row.hostname, limit: String(LIMIT) });
  if (row.siteId) params.set('siteId', row.siteId);
  const resp = await fetcher(`/devices/manual?${params.toString()}`);
  if (!resp.ok) throw new Error(`GET /devices/manual answered ${resp.status}`);
  const body = (await resp.json()) as { data?: Array<Partial<Device>> };
  return body.data?.find((asset) => asset.id === row.id) ?? null;
}
