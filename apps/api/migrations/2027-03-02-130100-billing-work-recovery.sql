-- Billing work that a row remembers until it is done (#15344).
--
-- Three marks. Each one is written in the same transaction as the business
-- change it belongs to, and cleared when the follow-up work is done. A later
-- pass finds what is still open by reading the row, not a queue.
--
-- An existing row gets no mark, so nothing that happened before this migration is
-- issued, mailed or pushed because of it. This file changes no row. The previous
-- API version ignores these columns and keeps working beside this one.
--
-- No RLS change: the three tables keep their policies. The new columns of the
-- two org tables are classified in CORE_TENANT_EXPORT_POLICY.

-- 1. A contract invoice that Breeze must issue and mail by itself.
--    auto_issue_state: NULL = nothing owed (auto-issue off, or billed before this
--    column existed); 'pending' = owed; 'done'; 'left' = staff changed, issued,
--    voided or deleted the invoice themselves, so Breeze leaves it to them;
--    'failed' = stopped before it was finished, staff were told.
ALTER TABLE contract_billing_periods ADD COLUMN IF NOT EXISTS auto_issue_state text;
ALTER TABLE contract_billing_periods ADD COLUMN IF NOT EXISTS auto_issue_owed_at timestamptz;
ALTER TABLE contract_billing_periods ADD COLUMN IF NOT EXISTS auto_issue_attempts integer NOT NULL DEFAULT 0;
-- The next time a pass may take the row: the backoff after a failure, and the
-- lease while somebody works on it.
ALTER TABLE contract_billing_periods ADD COLUMN IF NOT EXISTS auto_issue_next_attempt_at timestamptz;
-- invoices.updated_at of the draft as billing left it (same type, so the two
-- compare exactly). A different value means that somebody edited the draft.
ALTER TABLE contract_billing_periods ADD COLUMN IF NOT EXISTS auto_issue_draft_updated_at timestamp;
-- Set in the transaction that issues the invoice: Breeze issued it, not a person.
ALTER TABLE contract_billing_periods ADD COLUMN IF NOT EXISTS auto_issued_at timestamptz;
-- Mails that were handed to the mail server and never confirmed. Raised before a
-- mail leaves, lowered when the server refused it. Two at most, then staff decide.
ALTER TABLE contract_billing_periods ADD COLUMN IF NOT EXISTS auto_issue_unconfirmed_mails integer NOT NULL DEFAULT 0;
ALTER TABLE contract_billing_periods ADD COLUMN IF NOT EXISTS auto_issue_last_error text;

ALTER TABLE contract_billing_periods DROP CONSTRAINT IF EXISTS contract_billing_periods_auto_issue_state_chk;
ALTER TABLE contract_billing_periods ADD CONSTRAINT contract_billing_periods_auto_issue_state_chk
  CHECK (auto_issue_state IS NULL OR auto_issue_state IN ('pending', 'done', 'left', 'failed'));

CREATE INDEX IF NOT EXISTS contract_billing_periods_auto_issue_pending_idx
  ON contract_billing_periods (auto_issue_next_attempt_at)
  WHERE auto_issue_state = 'pending';

-- 2. A quote that is marked sent while its email is still on the way. Cleared
--    when the email step ends, whatever its result.
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS send_email_pending_since timestamptz;

-- 3. An invoice mapping can owe a void as well as a push. 'delete' stays the
--    word for a payment.
ALTER TABLE accounting_entity_mappings DROP CONSTRAINT IF EXISTS accounting_entity_mappings_pending_op_chk;
ALTER TABLE accounting_entity_mappings ADD CONSTRAINT accounting_entity_mappings_pending_op_chk
  CHECK (pending_op IS NULL OR pending_op IN ('push', 'delete', 'void'));

-- An invoice create that was sent and never confirmed may be in the books. The
-- first such create, or NULL when none is known.
ALTER TABLE accounting_entity_mappings ADD COLUMN IF NOT EXISTS create_unclear_since timestamptz;
-- Equal to updated_at when the writer of the row keeps create_unclear_since. The
-- previous API version writes updated_at only, and existing rows have NULL here:
-- both mean "nobody knows", and a push or void then looks in the books first.
ALTER TABLE accounting_entity_mappings ADD COLUMN IF NOT EXISTS create_checked_at timestamptz;
-- What Breeze asks a person before it links or creates such an invoice: the
-- question's id and what was found in the books. NULL = no open question.
ALTER TABLE accounting_entity_mappings ADD COLUMN IF NOT EXISTS push_question jsonb;
