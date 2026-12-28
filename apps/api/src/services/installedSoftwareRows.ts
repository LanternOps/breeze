/**
 * The row a software report lists: one installed title on one device, once per
 * version. Shared by the software report, the assistant's `software_inventory`
 * export and `GET /reports/data/software-inventory`.
 *
 * `software_inventory` holds exactly the items of each device's last accepted
 * inventory report (`services/softwareInventoryObservations.ts` deletes and
 * replaces a device's rows), so "installed now" needs no condition: the
 * device's Software tab (`routes/devices/software.ts`) and the Titles list
 * (`services/softwareInventoryReads.ts`) read the table the same way.
 *
 * An agent can report one title several times, for example from two registry
 * views or for two users. Those rows fold on the Titles list's key, name and
 * vendor without case, plus the version.
 *
 * Callers join `devices` and put every organization, site and device condition
 * on it.
 */
import { sql, type SQL } from 'drizzle-orm';
import { devices, softwareInventory } from '../db/schema';

/** GROUP BY of one report row. Every other `devices` column depends on the id. */
export function installedTitleGroup(): [typeof devices.id, SQL, SQL, typeof softwareInventory.version] {
  return [
    devices.id,
    sql`lower(${softwareInventory.name})`,
    sql`lower(coalesce(${softwareInventory.vendor}, ''))`,
    softwareInventory.version,
  ];
}

/** Aggregates over the folded rows; `installDate` is the earliest known one. */
export function installedTitleColumns() {
  return {
    name: sql<string>`min(${softwareInventory.name})`,
    publisher: sql<string | null>`min(${softwareInventory.vendor})`,
    installDate: sql<string | null>`min(${softwareInventory.installDate})`,
  };
}
