import { asc, sql } from 'drizzle-orm';
import { devices } from '../../db/schema';

/**
 * The order of a customer's devices and equipment: by the name the portal shows
 * (the display name, else the hostname), then the id, so that two devices of one
 * name keep their places from one page to the next.
 */
export const byDeviceName = () => [
  asc(sql`lower(coalesce(nullif(${devices.displayName}, ''), ${devices.hostname}))`),
  asc(devices.id),
];
