-- #3792: a full refund puts the invoice in a terminal `refunded` state, and the
-- database — not only application code — refuses to move it out again.
--
--   1. invoice_refunds: each refund is its own record (amount, reason, Stripe
--      refund id), instead of being visible only as a deleted payment.
--   2. Backfill: refund history for already fully-refunded Stripe payments, and
--      the terminal status for invoices those refunds emptied, which are payable
--      again today.
--   3. Guards: an invoice never leaves `refunded`; a refunded invoice never takes
--      a payment; a refunded Stripe mapping is never settled again.
--
-- The enum value was added (and committed) by 2027-02-10-100500.
SELECT set_config('breeze.scope', 'system', true);

-- ---------------------------------------------------------------------------
-- 1. Refund history (shape 1: direct org_id).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS invoice_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  invoice_id uuid NOT NULL,
  invoice_stripe_payment_id uuid,
  -- Principal returned against the invoice (invoice currency, major units). Zero
  -- is legal: a refund of only a processing fee returns no principal.
  amount numeric(12,2) NOT NULL,
  -- What Stripe refunded for this record, including any processing fee, in the
  -- charge currency's minor units.
  gross_amount_minor numeric(20,0) NOT NULL,
  currency_code char(3) NOT NULL,
  reason text,
  stripe_refund_id text,
  stripe_charge_id text,
  -- The stripe_financial_events row this record was applied from. NULL only for
  -- rows backfilled by this migration.
  stripe_event_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT invoice_refunds_amount_chk CHECK (amount >= 0),
  CONSTRAINT invoice_refunds_gross_chk CHECK (gross_amount_minor > 0),
  CONSTRAINT invoice_refunds_invoice_org_fk FOREIGN KEY (invoice_id, org_id)
    REFERENCES invoices(id, org_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT invoice_refunds_mapping_org_fk FOREIGN KEY (invoice_stripe_payment_id, org_id)
    REFERENCES invoice_stripe_payments(id, org_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
);
CREATE INDEX IF NOT EXISTS invoice_refunds_invoice_idx ON invoice_refunds (invoice_id);
CREATE INDEX IF NOT EXISTS invoice_refunds_org_idx ON invoice_refunds (org_id);
CREATE INDEX IF NOT EXISTS invoice_refunds_mapping_idx ON invoice_refunds (invoice_stripe_payment_id);
-- One record per applied provider event: a redelivered event can never record twice.
CREATE UNIQUE INDEX IF NOT EXISTS invoice_refunds_stripe_event_uq
  ON invoice_refunds (stripe_event_id) WHERE stripe_event_id IS NOT NULL;

ALTER TABLE invoice_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_refunds FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS breeze_org_isolation_select ON invoice_refunds;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON invoice_refunds;
DROP POLICY IF EXISTS breeze_org_isolation_update ON invoice_refunds;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON invoice_refunds;
CREATE POLICY breeze_org_isolation_select ON invoice_refunds
  FOR SELECT USING (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_insert ON invoice_refunds
  FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_update ON invoice_refunds
  FOR UPDATE USING (public.breeze_has_org_access(org_id))
  WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_delete ON invoice_refunds
  FOR DELETE USING (public.breeze_has_org_access(org_id));

-- The Stripe refund behind a charge.refunded event, captured best-effort by the
-- normalizer so the refund record can carry Stripe's id and reason. Not part of
-- payload_digest (a redelivery's lookup can see a later refund).
ALTER TABLE stripe_financial_events
  ADD COLUMN IF NOT EXISTS refund_id text,
  ADD COLUMN IF NOT EXISTS refund_reason text,
  ADD COLUMN IF NOT EXISTS refund_amount_minor numeric(20,0);

-- ---------------------------------------------------------------------------
-- 2. Backfill.
-- ---------------------------------------------------------------------------
-- History for every Stripe payment that was applied to its invoice and then
-- refunded in full. A full refund reverses all principal, so the principal is
-- the mapping's own amount. Partial refunds before this release get no
-- backfilled record (their per-refund principal split was never stored).
-- An autopay capture refunded before it was ever applied (no received/captured
-- stamp) never credited the invoice and is excluded. A Checkout capture is
-- always applied when it settles, so a refunded one counts even without the
-- stamps (rows older than those columns).
DO $$
DECLARE n bigint;
BEGIN
  INSERT INTO invoice_refunds (org_id, invoice_id, invoice_stripe_payment_id, amount,
                               gross_amount_minor, currency_code, created_at)
  SELECT m.org_id, m.invoice_id, m.id, m.amount, m.refunded_amount_minor,
         upper(m.currency)::char(3), COALESCE(m.last_event_at, m.updated_at)
    FROM invoice_stripe_payments m
   WHERE m.status = 'refunded'
     AND m.refunded_amount_minor > 0
     AND (m.payment_captured_at IS NOT NULL OR m.payment_received_at IS NOT NULL OR m.source = 'checkout')
     AND NOT EXISTS (SELECT 1 FROM invoice_refunds r WHERE r.invoice_stripe_payment_id = m.id);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN RAISE WARNING 'backfilled % invoice_refunds rows from fully refunded Stripe payments', n; END IF;
END $$;

-- Invoices refunded in full are what #3792 reports: payable again. Same rule
-- the reversal path applies from now on (invoiceService.markInvoiceRefunded):
-- no payment is left, the applied, fully refunded Stripe captures cover the
-- invoice total (a refunded deposit or part-payment stays open, as today), and
-- no Stripe payment on the invoice is under a dispute that could still be won
-- and restored.
DO $$
DECLARE n bigint;
BEGIN
  UPDATE invoices i
     SET status = 'refunded', balance = 0, paid_at = NULL, updated_at = now()
   WHERE i.status IN ('sent', 'partially_paid', 'overdue')
     AND i.voided_at IS NULL
     AND i.invoice_number IS NOT NULL
     AND i.amount_paid = 0
     AND i.total > 0
     AND NOT EXISTS (SELECT 1 FROM invoice_payments p WHERE p.invoice_id = i.id)
     AND NOT EXISTS (SELECT 1 FROM invoice_stripe_payments m
                      WHERE m.invoice_id = i.id
                        AND m.status IN ('succeeded', 'partially_refunded', 'disputed', 'partially_disputed'))
     AND (SELECT COALESCE(sum(m.amount), 0) FROM invoice_stripe_payments m
           WHERE m.invoice_id = i.id
             AND m.status = 'refunded'
             AND (m.payment_captured_at IS NOT NULL OR m.payment_received_at IS NOT NULL OR m.source = 'checkout'))
         >= i.total;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN RAISE WARNING 'marked % fully refunded invoices refunded (were payable again)', n; END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Guards. SQLSTATE 23514 (check_violation), like the other money guards.
-- ---------------------------------------------------------------------------
-- A refunded invoice owes nothing and holds no payment. Kept out of Drizzle like
-- the other SQL-only money CHECKs.
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_refunded_settled_chk;
ALTER TABLE invoices ADD CONSTRAINT invoices_refunded_settled_chk
  CHECK (status <> 'refunded' OR (amount_paid = 0 AND balance = 0));

-- (a) Terminal: nothing moves an invoice out of `refunded`. Re-billing is a new
-- invoice. Deletion (draft cleanup never applies; org erasure does) is untouched.
CREATE OR REPLACE FUNCTION breeze_guard_invoice_refunded_terminal() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'refunded' AND NEW.status IS DISTINCT FROM 'refunded' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'INVOICE_REFUNDED_TERMINAL',
      DETAIL = format('invoice %s is refunded; a refunded invoice never changes status', OLD.id);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS invoices_refunded_terminal_guard ON invoices;
CREATE TRIGGER invoices_refunded_terminal_guard BEFORE UPDATE OF status ON invoices
FOR EACH ROW WHEN (OLD.status = 'refunded')
EXECUTE FUNCTION breeze_guard_invoice_refunded_terminal();

-- (b) No payment lands on a refunded invoice. The parent read is FOR SHARE so a
-- writer that did not lock the invoice first waits for a concurrent refund to
-- commit and then sees it (every payment writer already locks the invoice FOR
-- UPDATE first, so this adds no wait for them). A missing invoice is left to
-- the foreign key.
CREATE OR REPLACE FUNCTION breeze_guard_invoice_payment_not_refunded() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE s text;
BEGIN
  SELECT i.status::text INTO s FROM invoices i WHERE i.id = NEW.invoice_id FOR SHARE;
  IF s = 'refunded' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'INVOICE_REFUNDED_NO_PAYMENTS',
      DETAIL = format('invoice %s is refunded; it cannot take a payment', NEW.invoice_id);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS invoice_payments_not_refunded_guard ON invoice_payments;
CREATE TRIGGER invoice_payments_not_refunded_guard BEFORE INSERT OR UPDATE OF invoice_id, amount ON invoice_payments
FOR EACH ROW EXECUTE FUNCTION breeze_guard_invoice_payment_not_refunded();

-- (c) Settle-replay guard: a fully refunded Stripe payment is final. Refunds
-- only ever grow (the reversal path keeps a high-water mark), so no legitimate
-- write moves a mapping off `refunded` or links a payment to it again. Only a
-- CHANGE of invoice_payment_id is refused, so an unrelated write (fee journal,
-- revocation sweep, org-merge repoint) to a legacy row still passes.
CREATE OR REPLACE FUNCTION breeze_guard_stripe_payment_refunded_terminal() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'refunded'
     AND (NEW.status IS DISTINCT FROM 'refunded'
          OR (NEW.invoice_payment_id IS NOT NULL
              AND NEW.invoice_payment_id IS DISTINCT FROM OLD.invoice_payment_id)) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'STRIPE_PAYMENT_REFUNDED_TERMINAL',
      DETAIL = format('Stripe payment mapping %s is refunded; it cannot be settled again', OLD.id);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS invoice_stripe_payments_refunded_terminal_guard ON invoice_stripe_payments;
CREATE TRIGGER invoice_stripe_payments_refunded_terminal_guard BEFORE UPDATE ON invoice_stripe_payments
FOR EACH ROW WHEN (OLD.status = 'refunded')
EXECUTE FUNCTION breeze_guard_stripe_payment_refunded_terminal();
