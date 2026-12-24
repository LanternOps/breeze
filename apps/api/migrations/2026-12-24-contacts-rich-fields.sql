-- 2026-12-24: universal identity fields on contacts (CIPP / Hudu / M365 import).
-- Native columns, provider-neutral: M365 and Google Workspace both map onto
-- department / company / address / employee_* / office_location / about /
-- preferred_language / photo_url. Provider-specific leftovers go through
-- custom_field_definitions (scope='contact') + contact_custom_field_values.
-- Idempotent; autoMigrate wraps the file in a transaction — no inner BEGIN/COMMIT.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'department') THEN
    ALTER TABLE contacts ADD COLUMN department varchar(255);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'company') THEN
    ALTER TABLE contacts ADD COLUMN company varchar(255);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'address_line1') THEN
    ALTER TABLE contacts ADD COLUMN address_line1 varchar(255);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'address_city') THEN
    ALTER TABLE contacts ADD COLUMN address_city varchar(128);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'address_state') THEN
    ALTER TABLE contacts ADD COLUMN address_state varchar(128);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'address_country') THEN
    ALTER TABLE contacts ADD COLUMN address_country varchar(128);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'address_postal_code') THEN
    ALTER TABLE contacts ADD COLUMN address_postal_code varchar(32);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'employee_id') THEN
    ALTER TABLE contacts ADD COLUMN employee_id varchar(64);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'employee_type') THEN
    ALTER TABLE contacts ADD COLUMN employee_type varchar(64);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'hire_date') THEN
    ALTER TABLE contacts ADD COLUMN hire_date timestamptz;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'office_location') THEN
    ALTER TABLE contacts ADD COLUMN office_location varchar(255);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'about') THEN
    ALTER TABLE contacts ADD COLUMN about text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'preferred_language') THEN
    ALTER TABLE contacts ADD COLUMN preferred_language varchar(32);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'photo_url') THEN
    ALTER TABLE contacts ADD COLUMN photo_url varchar(2048);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'active') THEN
    ALTER TABLE contacts ADD COLUMN active boolean NOT NULL DEFAULT true;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'privileged') THEN
    ALTER TABLE contacts ADD COLUMN privileged boolean NOT NULL DEFAULT false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'contacts' AND column_name = 'licensed') THEN
    ALTER TABLE contacts ADD COLUMN licensed boolean NOT NULL DEFAULT false;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'custom_field_scope') THEN
    CREATE TYPE custom_field_scope AS ENUM ('device', 'contact');
  END IF;
END $$;

ALTER TABLE custom_field_definitions
  ADD COLUMN IF NOT EXISTS scope custom_field_scope NOT NULL DEFAULT 'device';

CREATE TABLE IF NOT EXISTS contact_custom_field_values (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  field_key varchar(64) NOT NULL,
  value text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (contact_id, field_key)
);
