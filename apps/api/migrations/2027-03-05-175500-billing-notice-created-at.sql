-- #12283: when a billing notice was queued, so that a held one gets a real
-- maximum age (services/autopay/noticeOutbox.ts). now() is stable, so Postgres
-- stores it once for the existing rows and does not rewrite the table. Those
-- rows count from this migration, which can only lengthen their first window.
ALTER TABLE billing_notice_outbox ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
