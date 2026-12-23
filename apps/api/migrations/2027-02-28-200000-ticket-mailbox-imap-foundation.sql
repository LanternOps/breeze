ALTER TABLE ticket_mailbox_connections
  ADD COLUMN IF NOT EXISTS imap_host varchar(253),
  ADD COLUMN IF NOT EXISTS imap_username text,
  ADD COLUMN IF NOT EXISTS imap_folder text,
  ADD COLUMN IF NOT EXISTS imap_password_encrypted text,
  DROP CONSTRAINT IF EXISTS ticket_mailbox_connections_provider_check,
  DROP CONSTRAINT IF EXISTS ticket_mailbox_connections_connected_requires_verified_tenant,
  DROP CONSTRAINT IF EXISTS ticket_mailbox_connections_provider_fields_consistent,
  DROP CONSTRAINT IF EXISTS ticket_mailbox_connections_imap_fields_check;

ALTER TABLE ticket_mailbox_connections
  ADD CONSTRAINT ticket_mailbox_connections_provider_check
    CHECK (provider IN ('m365', 'gmail', 'imap')),
  ADD CONSTRAINT ticket_mailbox_connections_connected_requires_verified_tenant
    CHECK (status <> 'connected'
      OR (provider = 'm365' AND tenant_id IS NOT NULL)
      OR (provider = 'gmail' AND google_account_sub IS NOT NULL AND org_id IS NOT NULL)
      OR (provider = 'imap' AND imap_password_encrypted IS NOT NULL AND eligible_after IS NOT NULL)),
  ADD CONSTRAINT ticket_mailbox_connections_provider_fields_consistent
    CHECK ((provider = 'm365' AND org_id IS NULL AND google_account_sub IS NULL AND history_id IS NULL)
      OR (provider = 'gmail' AND tenant_id IS NULL
        AND baseline_skipped_count = 0 AND baseline_completed_at IS NULL)
      OR (provider = 'imap'
        AND org_id IS NULL AND tenant_id IS NULL AND google_account_sub IS NULL
        AND history_id IS NULL AND delta_link IS NULL
        AND baseline_skipped_count = 0 AND baseline_completed_at IS NULL)),
  ADD CONSTRAINT ticket_mailbox_connections_imap_fields_check
    CHECK ((provider = 'imap'
        AND imap_host IS NOT NULL AND imap_username IS NOT NULL AND imap_folder IS NOT NULL)
      OR (provider <> 'imap' AND imap_host IS NULL AND imap_username IS NULL
        AND imap_folder IS NULL AND imap_password_encrypted IS NULL));
