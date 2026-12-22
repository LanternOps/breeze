-- Breeze Assist requests (#13417): validate the device-link sources added by
-- 2027-02-11-101200-ticket-link-provenance-assist.sql in a separate transaction.
-- PostgreSQL releases the CHECK replacement's ACCESS EXCLUSIVE lock at commit.
-- Validation takes SHARE UPDATE EXCLUSIVE, allowing ticket writes during the scan.

SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.tickets VALIDATE CONSTRAINT tickets_device_link_source_chk;
