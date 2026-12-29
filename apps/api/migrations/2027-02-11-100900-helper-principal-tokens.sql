-- Per-person Breeze Assist credentials (#13240 W04, Task 16).
-- Spec: docs/superpowers/specs/helper/2026-12-04-breeze-assist-first-class-design.md §4, §9.
--
--   helper_principal_tokens  one row per minted credential: the device, the OS
--                            account it was minted for, and the sha256 of the
--                            credential. The plaintext is never stored.
--
-- Device state, not config, so `org_id NOT NULL` is the DEVICE's org and the
-- partner-wide-first shape does not apply. RLS shape 1 (direct org_id).
--
-- The install binding: agent_id and ownership_epoch are copied from the device
-- at mint. A credential is live only while both still equal the device's
-- current values (services/helperPrincipalTokens.ts), so re-enrolment,
-- reattachment and a change of hands end it even before it is revoked.
--
-- Two devices columns:
--   assist_principal_protocol_version  the agent's claimed capability, rewritten
--                                      on every heartbeat (non-sticky).
--   assist_identity_enforced_at        set once, by the heartbeat; never cleared.
--
-- This file writes no rows, so no system-scope election is needed.

ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS assist_principal_protocol_version smallint NOT NULL DEFAULT 0;
ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS assist_identity_enforced_at timestamptz;

CREATE TABLE IF NOT EXISTS helper_principal_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  device_id uuid NOT NULL,
  agent_id varchar(64) NOT NULL,
  ownership_epoch integer NOT NULL,
  principal_key varchar(200) NOT NULL,
  principal_kind varchar(20) NOT NULL,
  display_username varchar(256),
  win_session_id integer,
  token_hash char(64) NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoke_reason varchar(40),
  CONSTRAINT helper_principal_tokens_token_hash_uniq UNIQUE (token_hash),
  -- Composite (device_id, org_id) FK: a row can only name a device of the org
  -- it claims. No ON UPDATE CASCADE: the device org move deletes the rows
  -- (CORE_DEVICE_ORG_MOVE_DELETE_TABLES); under an org merge the database
  -- restamp (breeze_cascade_device_org_id) repoints them, and the advanced
  -- ownership epoch leaves them dead. DEFERRABLE INITIALLY IMMEDIATE is
  -- mandatory for composite org FKs (org merge defers constraints).
  CONSTRAINT helper_principal_tokens_device_fk FOREIGN KEY (device_id, org_id)
    REFERENCES devices (id, org_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT helper_principal_tokens_kind_chk
    CHECK (principal_kind IN ('windows_sid', 'macos_guid', 'linux_uid')),
  -- The owner key's prefix names its kind, so a key can never be read as
  -- another kind's key.
  CONSTRAINT helper_principal_tokens_key_kind_chk CHECK (
    (principal_kind = 'windows_sid' AND principal_key LIKE 'win:_%')
    OR (principal_kind = 'macos_guid' AND principal_key LIKE 'mac:_%')
    OR (principal_kind = 'linux_uid' AND principal_key LIKE 'lin:_%')
  ),
  CONSTRAINT helper_principal_tokens_hash_chk CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT helper_principal_tokens_expiry_chk CHECK (expires_at > issued_at),
  CONSTRAINT helper_principal_tokens_revoke_reason_chk CHECK (
    revoke_reason IS NULL
    OR revoke_reason IN ('session_ended', 'device_moved', 'reenrolled', 'assist_disabled', 'rotated')
  ),
  CONSTRAINT helper_principal_tokens_revoked_pair_chk
    CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);

-- One live credential per device and owner. Minting revokes the earlier live
-- row for the key in the same transaction.
CREATE UNIQUE INDEX IF NOT EXISTS helper_principal_tokens_live_owner_uq
  ON helper_principal_tokens (device_id, principal_key)
  WHERE revoked_at IS NULL;
-- Device delete cascade, the move delete and per-device revokes.
CREATE INDEX IF NOT EXISTS helper_principal_tokens_device_idx
  ON helper_principal_tokens (device_id);
-- Org erasure, org merge and the organizations cascade.
CREATE INDEX IF NOT EXISTS helper_principal_tokens_org_idx
  ON helper_principal_tokens (org_id);

-- RLS shape 1 (direct NOT NULL org_id). breeze_has_org_access already grants
-- system scope, so there is no separate system branch.
ALTER TABLE helper_principal_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE helper_principal_tokens FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_org_isolation_select ON helper_principal_tokens;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON helper_principal_tokens;
DROP POLICY IF EXISTS breeze_org_isolation_update ON helper_principal_tokens;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON helper_principal_tokens;

CREATE POLICY breeze_org_isolation_select ON helper_principal_tokens
  FOR SELECT USING (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_insert ON helper_principal_tokens
  FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_update ON helper_principal_tokens
  FOR UPDATE USING (public.breeze_has_org_access(org_id))
  WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_delete ON helper_principal_tokens
  FOR DELETE USING (public.breeze_has_org_access(org_id));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON helper_principal_tokens TO breeze_app;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Device org move. A credential is minted for one org and must not follow the
-- device into another: this BEFORE UPDATE OF org_id trigger deletes the
-- device's rows before the composite FK's immediate check and before the AFTER
-- restamp (breeze_cascade_device_org_id()) runs, so every path that moves a
-- device (the app mover, an assignment out of a holding org, a raw UPDATE)
-- ends its credentials. The app mover also lists the table in
-- CORE_DEVICE_ORG_MOVE_DELETE_TABLES; this trigger is what makes the other
-- paths safe.
--
-- Skipped while the source org is fenced for a merge: the merge repoints the
-- rows under deferred constraints (orgMergeRegistry `repoint`), as
-- breeze_learned_networks_device_moved does. The merge advances the device's
-- ownership epoch, so a repointed row is no longer live.
--
-- Never RAISEs. SECURITY DEFINER with in-body system scope, saved and restored
-- before RETURN.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.breeze_helper_principal_tokens_device_moved()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  IF NOT EXISTS (
    SELECT 1 FROM public.organizations o WHERE o.id = OLD.org_id AND o.status::text = 'merging'
  ) THEN
    DELETE FROM public.helper_principal_tokens WHERE device_id = OLD.id;
  END IF;
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS breeze_helper_principal_tokens_device_moved ON public.devices;
CREATE TRIGGER breeze_helper_principal_tokens_device_moved
  BEFORE UPDATE OF org_id ON public.devices FOR EACH ROW
  WHEN (NEW.org_id IS DISTINCT FROM OLD.org_id)
  EXECUTE FUNCTION public.breeze_helper_principal_tokens_device_moved();

-- Trigger-only body; nobody calls it directly.
REVOKE ALL ON FUNCTION public.breeze_helper_principal_tokens_device_moved() FROM PUBLIC;
