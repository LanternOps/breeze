-- #3792: a full refund puts an invoice in a terminal `refunded` status.
--
-- On its own because a value added by ALTER TYPE ... ADD VALUE cannot be used
-- until the transaction that added it commits, and autoMigrate runs each file
-- in one transaction. The table, guards and backfill that use the value live in
-- 2027-02-10-100510-invoice-refunds-terminal-guards.sql.
--
-- Appended last: INVOICE_STATUSES (packages/shared/src/types/billing-enums.ts)
-- mirrors this enum's order.
ALTER TYPE invoice_status ADD VALUE IF NOT EXISTS 'refunded';
