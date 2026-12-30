-- mobile_devices.installation_id: the app installation that registered the row.
--
-- device_id usually holds that id. It does not when the id is held by another
-- person's row, or by a blocked one: the registration then takes another id.
-- Signing out of the phone app turns the notifications of the person's rows for
-- that installation off, and finds such a row through this column.
--
-- NULL: the caller named no installation, or the row was last registered before
-- this column existed. The app registers again each time it is opened, which
-- fills it.
--
-- Expansion only: one nullable column, no default, no rows written, no policy
-- change (mobile_devices keeps its policies). The previous release neither reads
-- nor writes it. No index: it is only compared within one user's rows, which
-- mobile_devices_user_status_idx finds.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS.

ALTER TABLE mobile_devices ADD COLUMN IF NOT EXISTS installation_id varchar(255);
