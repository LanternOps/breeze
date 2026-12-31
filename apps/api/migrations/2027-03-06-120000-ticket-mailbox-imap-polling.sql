-- Phase 2 of #10952: poll a self-hosted IMAP mailbox for inbound mail.
-- imap_uid_validity and imap_last_uid are the poll cursor for provider 'imap':
-- the UIDVALIDITY of the folder the cursor was seeded in, and the highest UID
-- the sweep has imported. A folder whose server-reported UIDVALIDITY differs
-- from the stored one has had its UIDs recycled, so the mailbox pauses for an
-- operator re-baseline instead of re-importing or skipping mail. Both stay NULL
-- until the first sweep seeds them (the ticket_mailbox_connections_imap_fields_check
-- constraint only governs the phase-1 credential columns, which stay as they were).
ALTER TABLE ticket_mailbox_connections
  ADD COLUMN IF NOT EXISTS imap_uid_validity varchar(64),
  ADD COLUMN IF NOT EXISTS imap_last_uid bigint;