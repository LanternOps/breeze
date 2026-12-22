/**
 * Lock order between a device row and the discovered assets that link it
 * (`discovered_assets.linked_device_id`). Every transaction in the server that
 * row-locks both takes:
 *
 *   1. the device row first;
 *   2. then the assets linking it, in ascending id, in one statement.
 *
 * The paths, and the device lock each takes:
 *   - device org move (deviceOrgMove/moveDeviceOrgInTransaction.ts): FOR UPDATE,
 *     then the linked assets at the link clear after the org flip;
 *   - device deletion (deviceDeletion.ts): FOR UPDATE as its first statement,
 *     then the linked assets before the detach;
 *   - hardware-health ingest (hardwareHealth/ingest.ts): FOR KEY SHARE for the
 *     whole ingest, FOR SHARE in the controller link, then the MAC-matching
 *     assets FOR UPDATE in id order (discovery/agentReportedBmcLink.ts);
 *   - scan result writer (jobs/discoveryWorker.ts processResults): FOR KEY SHARE
 *     on the device an asset links, before that asset's write, re-reading the
 *     link under the asset lock.
 *
 * The device lock is what orders them. The move and the delete take FOR UPDATE,
 * which conflicts with every other row lock, so whichever side holds any lock on
 * the device first makes the other wait before it touches an asset of that
 * device. Two transactions that lock several assets of one device both hold the
 * device first, so their asset orders cannot cross; the id order is for writers
 * that lock assets without the device.
 *
 * Postgres re-checks `linked_device_id`'s foreign key, taking FOR KEY SHARE on
 * the linked device, whenever a statement sets a non-null link and whenever a
 * transaction writes a row it already wrote, even if the link is unchanged.
 * Those checks lock a device after an asset. Every path that takes an asset
 * before a device, and why it does not cross the move or the delete (which
 * wait only on assets whose committed link names their device):
 *   - the scan's second write of an asset (approval and online state): it
 *     re-checks the device the scan locked before the first write, or the
 *     device the scan itself just linked (next two items). When the link
 *     changed between the scan's read and its asset write, the scan does not
 *     write that asset again, so it does not lock the newly linked device;
 *   - the scan's controller link (discovery/agentReportedBmcLink.ts, called
 *     from processResults in a savepoint): the asset is held, then the
 *     candidate device FOR SHARE, then its MAC-matching assets. It runs only for
 *     an asset with no same-site link: the asset's committed link is empty, or
 *     names a device the scan locked before the write (or one linked in the
 *     window: the residual below). Another asset of the candidate that this
 *     scan already wrote was written after the scan locked the candidate;
 *   - the scan's automatic link by NIC MAC (processResults, savepoint): the link
 *     write's foreign-key check locks the matched device, then the role
 *     propagation writes it. Same condition as the controller link;
 *   - the manual link route (routes/discovery.ts): the foreign-key check locks
 *     the new device after the asset; the committed link names another device
 *     or none, and re-linking the same device makes no check.
 *
 * Residual: when the link changed in that window, the scan still holds the
 * asset without the newly linked device. If a later host of the same scan
 * locks that device (an asset linking it, an automatic or controller link to
 * it, a role write) while a move or delete of it waits on the first asset, the
 * two deadlock. Postgres aborts one: the move retries (routes/devices/moveOrg.ts,
 * then answers busy); the delete answers busy; a scan failing in a savepoint
 * logs and skips that host's link; a scan failing outside one fails its job,
 * and the queue retries the job, which stores the results again.
 *
 * Not a device/asset pair, recorded here because it crosses the same writers:
 * a device's org or site change and an asset write each lock the site's
 * topology_site_state row through topology_capture_legacy_change.
 *
 * Tests: __tests__/integration/deviceAssetLockOrder.integration.test.ts.
 */
import { sql, type SQL } from 'drizzle-orm';

export interface LockExecutor {
  execute(query: SQL): Promise<unknown>;
}

/** The device lock a writer takes before writing an asset that links the device. */
export async function lockDeviceBeforeLinkedAsset(executor: LockExecutor, deviceId: string): Promise<void> {
  await executor.execute(sql`SELECT id FROM devices WHERE id = ${deviceId}::uuid FOR KEY SHARE`);
}

/** Locks every asset linking the device, in ascending id. The caller already holds the device. */
export async function lockLinkedDiscoveredAssets(executor: LockExecutor, deviceId: string): Promise<void> {
  await executor.execute(sql`SELECT id FROM discovered_assets WHERE linked_device_id = ${deviceId}::uuid ORDER BY id FOR UPDATE`);
}

/**
 * Clears the links to the device from assets outside `keepOrgId`, locking those
 * assets in ascending id within the same statement. The caller already holds
 * the device.
 */
export async function detachLinkedDiscoveredAssetsOutsideOrg(
  executor: LockExecutor,
  deviceId: string,
  keepOrgId: string,
): Promise<void> {
  await executor.execute(sql`WITH linked AS MATERIALIZED (
      SELECT id FROM discovered_assets
      WHERE linked_device_id = ${deviceId}::uuid AND org_id <> ${keepOrgId}::uuid
      ORDER BY id FOR UPDATE
    )
    UPDATE discovered_assets SET linked_device_id = NULL, link_source = NULL, updated_at = now()
    FROM linked WHERE discovered_assets.id = linked.id`);
}
