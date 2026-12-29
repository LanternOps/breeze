-- CIPP import domains now land in the native customer_email_domains table
-- (Settings -> Domains), not a column on organizations. Drop the
-- organizations.domains column added by 2027-03-03-120300.
ALTER TABLE organizations DROP COLUMN IF EXISTS domains;
