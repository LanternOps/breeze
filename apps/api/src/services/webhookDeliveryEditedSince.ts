import { sql } from 'drizzle-orm';
import { webhookDeliveries, webhooks } from '../db/schema';

// The upgrade backfill's comparison (2027-02-16-210000), evaluated in SQL in
// the caller's session, in a query that has both `webhooks` and
// `webhook_deliveries` in scope. webhooks.updated_at is the API's UTC wall
// clock; a fan-out delivery's created_at is the column default now(), the
// session time zone's wall clock, so it is converted to UTC first (a no-op on
// a UTC database). A row the test-send or retry route recorded carries the
// API's UTC clock in whole milliseconds; such a row is also compared as
// written, and counts as edited if either reading puts the edit after it.
// The clocks differ in precision and can drift apart, so an edit up to one
// second before the recorded time also counts as after it.
export const webhookEditedSinceRecorded = sql<boolean>`(${webhooks.updatedAt} > ((${webhookDeliveries.createdAt} AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'UTC') - interval '1 second'
  OR (extract(microseconds FROM ${webhookDeliveries.createdAt})::bigint % 1000 = 0 AND ${webhooks.updatedAt} > ${webhookDeliveries.createdAt} - interval '1 second'))`;
