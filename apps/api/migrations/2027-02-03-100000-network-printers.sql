-- Printer supplies W01a (#13018): the four network printer tables, their RLS and their tenancy FKs.
-- Nothing writes these tables yet. Spec: docs/superpowers/specs/monitoring/2026-12-03-printer-supplies-dashboard-design.md §5.3
-- Plan: docs/superpowers/plans/monitoring/2026-12-03-printer-supplies-w01a-schema-tenancy.md
--
-- WHAT
-- ----
--   network_printers                       current printer state, one row per SNMP enrollment that has ever
--                                          returned printer data. PK (snmp_device_id)
--   network_printer_supplies               current state of one supply slot. PK (snmp_device_id, supply_instance)
--   network_printer_daily_readings         one page-counter reading per enrollment per UTC day.
--                                          PK (snmp_device_id, reading_date)
--   network_printer_supply_daily_readings  one level reading per supply slot per UTC day.
--                                          PK (snmp_device_id, supply_instance, reading_date)
--   snmp_devices                           + UNIQUE (id, org_id), the target of the four composite FKs
--
-- All four are tenancy shape 1 (direct org_id, RLS enabled + forced, the four breeze_has_org_access policies).
-- No id columns (the primary key is the natural key) and no json/jsonb.
--
-- org_id NOT NULL: these rows are derived readings of one org's SNMP enrollment. They are not a policy, template
-- or other config a partner defines once for many orgs.
--
-- The key column is snmp_device_id, never device_id: these rows do not name a Breeze agent device, and the
-- device-side cascade and org-move lists key on that column name.
--
-- COHERENCE
-- ---------
-- Every table names its enrollment through (snmp_device_id, org_id) -> snmp_devices (id, org_id), so a printer row
-- can never sit in a different org from its enrollment. ON DELETE CASCADE: deleting the enrollment (an asset hard
-- delete, an org erasure) takes its printer rows with it. ON UPDATE NO ACTION. DEFERRABLE INITIALLY IMMEDIATE: org
-- merge runs SET CONSTRAINTS ALL DEFERRED and repoints the enrollment and these rows in separate statements.
-- org_id also references organizations (id) directly, NO ACTION, like every org-cascade table.
--
-- LOCKS
-- -----
-- One transaction; every lock is held until it commits. In order:
--   1. The four new tables, their indexes, RLS and grants: no lock on an existing table.
--   2. organizations, SHARE ROW EXCLUSIVE, for the four org_id FKs. Each is validated against an empty new table:
--      zero rows to check, so at most a cheap read of organizations.
--   3. Last: snmp_devices, ACCESS EXCLUSIVE (blocks its readers and writers, the SNMP poll scheduler and worker,
--      until commit) for the UNIQUE (id, org_id), an index build over snmp_devices (one row per SNMP enrollment);
--      then the four composite FKs, validated the same way against the empty new tables.
-- So snmp_devices is blocked only for the last statements and the commit. Readers of organizations are never
-- blocked (SHARE ROW EXCLUSIVE does not conflict with ACCESS SHARE), but its writers (org create, update, delete)
-- wait from step 2 until commit, including any lock_timeout wait in step 3.
--
-- lock_timeout bounds each wait: if a long transaction holds one of these tables, the file fails after 5 s instead
-- of queueing every later reader behind it, and re-runs on next start. It bounds waits only, not holds.
--
-- Idempotent throughout (IF NOT EXISTS, guarded ADD CONSTRAINT, pg_policies existence checks). Writes no rows, so no
-- breeze.scope election. No inner BEGIN/COMMIT.

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Tables and indexes
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.network_printers (
  snmp_device_id uuid NOT NULL,
  org_id uuid NOT NULL,
  serial_number varchar(128),
  life_count bigint,
  life_count_instance varchar(200),
  detected_error_state varchar(64),
  first_reading_at timestamptz NOT NULL,
  observed_at timestamptz NOT NULL,
  CONSTRAINT network_printers_pkey PRIMARY KEY (snmp_device_id)
);

CREATE TABLE IF NOT EXISTS public.network_printer_supplies (
  snmp_device_id uuid NOT NULL,
  org_id uuid NOT NULL,
  supply_instance varchar(200) NOT NULL,
  supply_type smallint,
  description varchar(255),
  colorant varchar(64),
  level integer,
  max_capacity integer,
  first_seen_at timestamptz NOT NULL,
  observed_at timestamptz NOT NULL,
  CONSTRAINT network_printer_supplies_pkey PRIMARY KEY (snmp_device_id, supply_instance)
);

CREATE TABLE IF NOT EXISTS public.network_printer_daily_readings (
  snmp_device_id uuid NOT NULL,
  org_id uuid NOT NULL,
  reading_date date NOT NULL,
  life_count bigint,
  serial_number varchar(128),
  CONSTRAINT network_printer_daily_readings_pkey PRIMARY KEY (snmp_device_id, reading_date)
);

CREATE TABLE IF NOT EXISTS public.network_printer_supply_daily_readings (
  snmp_device_id uuid NOT NULL,
  org_id uuid NOT NULL,
  supply_instance varchar(200) NOT NULL,
  reading_date date NOT NULL,
  level integer,
  max_capacity integer,
  CONSTRAINT network_printer_supply_daily_readings_pkey PRIMARY KEY (snmp_device_id, supply_instance, reading_date)
);

CREATE INDEX IF NOT EXISTS network_printers_org_id_idx ON public.network_printers (org_id);
CREATE INDEX IF NOT EXISTS network_printer_supplies_org_id_idx ON public.network_printer_supplies (org_id);
CREATE INDEX IF NOT EXISTS network_printer_daily_readings_org_date_idx
  ON public.network_printer_daily_readings (org_id, reading_date);
CREATE INDEX IF NOT EXISTS network_printer_supply_daily_readings_org_date_idx
  ON public.network_printer_supply_daily_readings (org_id, reading_date);

-- ---------------------------------------------------------------------------
-- 2. RLS shape 1: enabled + forced, the four standard org-isolation policies and the breeze_app grant
--    (block copied from 2027-01-29-100000-learned-networks.sql).
-- ---------------------------------------------------------------------------
ALTER TABLE public.network_printers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.network_printers FORCE ROW LEVEL SECURITY;
ALTER TABLE public.network_printer_supplies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.network_printer_supplies FORCE ROW LEVEL SECURITY;
ALTER TABLE public.network_printer_daily_readings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.network_printer_daily_readings FORCE ROW LEVEL SECURITY;
ALTER TABLE public.network_printer_supply_daily_readings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.network_printer_supply_daily_readings FORCE ROW LEVEL SECURITY;

DO $$
DECLARE table_name text; command text; policy_name text; clause text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['network_printers','network_printer_supplies','network_printer_daily_readings','network_printer_supply_daily_readings'] LOOP
    FOREACH command IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE'] LOOP
      policy_name := 'breeze_org_isolation_' || lower(command);
      clause := CASE command
        WHEN 'INSERT' THEN 'WITH CHECK (public.breeze_has_org_access(org_id))'
        WHEN 'UPDATE' THEN 'USING (public.breeze_has_org_access(org_id)) WITH CHECK (public.breeze_has_org_access(org_id))'
        ELSE 'USING (public.breeze_has_org_access(org_id))' END;
      IF NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public'
        AND p.tablename = table_name AND p.policyname = policy_name) THEN
        EXECUTE format('CREATE POLICY %I ON public.%I FOR %s %s', policy_name, table_name, command, clause);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO breeze_app', table_name);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 3. organizations FKs (NO ACTION; the org cascade deletes these tables before organizations)
-- ---------------------------------------------------------------------------
DO $$ BEGIN
  ALTER TABLE public.network_printers ADD CONSTRAINT network_printers_org_id_fkey
    FOREIGN KEY (org_id) REFERENCES public.organizations (id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.network_printer_supplies ADD CONSTRAINT network_printer_supplies_org_id_fkey
    FOREIGN KEY (org_id) REFERENCES public.organizations (id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.network_printer_daily_readings ADD CONSTRAINT network_printer_daily_readings_org_id_fkey
    FOREIGN KEY (org_id) REFERENCES public.organizations (id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.network_printer_supply_daily_readings ADD CONSTRAINT network_printer_supply_daily_readings_org_id_fkey
    FOREIGN KEY (org_id) REFERENCES public.organizations (id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------------------
-- 4. Last, so the ACCESS EXCLUSIVE lock on snmp_devices is held only briefly (see LOCKS): the parent UNIQUE and
--    the four composite enrollment FKs.
-- ---------------------------------------------------------------------------
DO $$ BEGIN
  ALTER TABLE public.snmp_devices ADD CONSTRAINT snmp_devices_id_org_uq UNIQUE (id, org_id);
EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.network_printers ADD CONSTRAINT network_printers_snmp_device_org_fk
    FOREIGN KEY (snmp_device_id, org_id) REFERENCES public.snmp_devices (id, org_id)
    ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.network_printer_supplies ADD CONSTRAINT network_printer_supplies_snmp_device_org_fk
    FOREIGN KEY (snmp_device_id, org_id) REFERENCES public.snmp_devices (id, org_id)
    ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.network_printer_daily_readings ADD CONSTRAINT network_printer_daily_readings_snmp_device_org_fk
    FOREIGN KEY (snmp_device_id, org_id) REFERENCES public.snmp_devices (id, org_id)
    ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.network_printer_supply_daily_readings ADD CONSTRAINT network_printer_supply_daily_readings_snmp_device_org_fk
    FOREIGN KEY (snmp_device_id, org_id) REFERENCES public.snmp_devices (id, org_id)
    ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
