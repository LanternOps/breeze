-- The rule revision whose review state a save settled (#13824 C7).
--
--   review_settled_revision  the filter_revision a group save judged against
--                            the state it heads to, and confirmed any move
--                            into or out of review for. NULL = no save has
--                            settled one since this column was added.
--
-- A partner-wide group's save stores the union of its old and new rules'
-- fields, and the queued evaluation narrows that list once every
-- organization's members come from the new rule. The finalize narrows a list
-- in a way that changes whether the group is reviewed only when this column
-- equals the revision it finalizes, so the narrowing never takes a group out
-- of review that no confirmed save took out. Organization groups narrow in the
-- save itself and leave it NULL.
--
-- Nullable, so existing rows are valid as they stand.
--
-- Tenancy: device_groups keeps its existing policies; the new column inherits
-- them. The column is classified `included` in CORE_TENANT_EXPORT_POLICY (a
-- monotonic counter, no customer content).
--
-- Writes no rows, so no breeze.scope election. Idempotent: ADD COLUMN IF NOT
-- EXISTS.

ALTER TABLE public.device_groups
  ADD COLUMN IF NOT EXISTS review_settled_revision integer;
