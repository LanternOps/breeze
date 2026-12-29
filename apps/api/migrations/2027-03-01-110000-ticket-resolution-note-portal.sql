-- tickets.resolution_note_portal_visible: this ticket's resolution note may be
-- shown to the requester in the customer portal.
--
-- No backfill, on purpose: every existing row stays false, so a note written
-- before this upgrade never appears by itself. changeTicketStatus
-- (services/ticketService.ts) sets it in the same write that stores a note.
--
-- Lock behaviour: ADD COLUMN with a constant DEFAULT is metadata-only (no table
-- rewrite, no row writes).
--
-- Tenancy: no new table and no policy change; the column inherits the tickets
-- policies. Idempotent. Writes no rows, so no breeze.scope election.

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS resolution_note_portal_visible boolean NOT NULL DEFAULT false;
