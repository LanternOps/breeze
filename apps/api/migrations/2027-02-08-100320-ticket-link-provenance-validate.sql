-- AI-run helpdesk loop W03 (#4176, sub-issue #12386): validates the CHECKs and
-- foreign keys that 2027-02-08-100300-ticket-link-provenance.sql added
-- NOT VALID, after 2027-02-08-100310-ticket-link-provenance-backfill.sql has
-- stamped the existing rows.
--
-- A separate file, so each scan runs in this file's own short transaction
-- instead of under the 100300 file's ACCESS EXCLUSIVE locks. VALIDATE
-- CONSTRAINT takes SHARE UPDATE EXCLUSIVE on the table, which does not
-- conflict with the ROW EXCLUSIVE lock writers take, so ticket and contact
-- writes continue during the scans. A foreign key's VALIDATE takes ROW SHARE
-- on users, which blocks no user write.
--
-- No existing row can fail: every new column was NULL (or the 'unknown'
-- default) before the backfill, and the backfill writes only listed values.
--
-- Transactional (no no-transaction directive): VALIDATE needs only to run
-- outside the transaction holding the ALTERs, and integration replayMigration
-- refuses files that carry the directive. Idempotent: validating a valid
-- constraint is a no-op.
-- Writes no rows; elects system scope first anyway, per the migrations README.

SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.tickets VALIDATE CONSTRAINT tickets_device_link_source_chk;
ALTER TABLE public.tickets VALIDATE CONSTRAINT tickets_requester_verification_chk;
ALTER TABLE public.tickets VALIDATE CONSTRAINT tickets_device_link_needs_device_chk;
ALTER TABLE public.tickets VALIDATE CONSTRAINT tickets_device_link_confirmed_at_chk;
ALTER TABLE public.tickets VALIDATE CONSTRAINT tickets_device_link_confirmed_by_fk;

ALTER TABLE public.contacts VALIDATE CONSTRAINT contacts_created_via_chk;
ALTER TABLE public.contacts VALIDATE CONSTRAINT contacts_requester_confirmed_at_chk;
ALTER TABLE public.contacts VALIDATE CONSTRAINT contacts_requester_confirmed_by_fk;
