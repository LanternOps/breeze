-- Org-access predicate that takes the caller's tenant context as arguments.
--
-- A policy can call
--   public.breeze_has_org_access(org_id,
--     (SELECT public.breeze_current_scope()),
--     (SELECT public.breeze_accessible_org_ids()))
-- so that PostgreSQL evaluates the caller's tenant context once per statement.
-- Given those two lookups, it answers exactly like the one-argument
-- breeze_has_org_access(uuid).
--
-- Also creates the owner-only ledger that records each change to a policy's
-- stored text (section 2) and the scanner that switches a policy expression's
-- text between the two call forms (section 3).
--
-- Idempotent. Safe to re-apply.

SELECT set_config('breeze.scope', 'system', true);

-- ---------------------------------------------------------------------------
-- 1. Three-argument org-access predicate
--
-- A plain SQL expression over its arguments, so the planner inlines it into
-- the policy. No SET clause, not STRICT, not SECURITY DEFINER: any of those
-- would stop the inlining. It keeps the default EXECUTE privileges, the same
-- as the one-argument helper.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.breeze_has_org_access(target_org_id uuid, caller_scope text, caller_org_ids uuid[])
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT (caller_scope = 'system') OR COALESCE(target_org_id = ANY (caller_org_ids), false)
$$;

-- ---------------------------------------------------------------------------
-- 2. Ledger of policy text changes
--
-- One row per policy whose stored text has been switched between the
-- one-argument helper call and the three-argument call above. It keeps the
-- text as it was before the first change (deparsed under a pinned search
-- path), a hex sha256 of the text as stored after the change
-- (coalesce(qual,'') || chr(31) || coalesce(with_check,'')), and the outcome
-- of the last attempt.
--
-- Owner-only. No tenant column. breeze_app holds no privilege on it: a
-- breeze_app session can claim system scope, so the grant, not RLS, is the
-- barrier. ensureAppRole.ts re-revokes it after its blanket boot grant, and a
-- trigger refuses writes from breeze_app in the moment between the two.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.breeze_policy_predicate_ledger (
  table_schema        text        NOT NULL,
  table_name          text        NOT NULL,
  policy_name         text        NOT NULL,
  state               text        NOT NULL,
  original_qual       text,
  original_with_check text,
  installed_hash      text,
  attempts            integer     NOT NULL DEFAULT 0,
  last_sqlstate       text,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT breeze_policy_predicate_ledger_pkey PRIMARY KEY (table_schema, table_name, policy_name),
  CONSTRAINT breeze_policy_predicate_ledger_state_chk CHECK (
    state IN ('per_statement', 'per_row', 'unsupported_argument', 'lock_skipped', 'verify_failed', 'conflict', 'error')
  )
);

ALTER TABLE public.breeze_policy_predicate_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.breeze_policy_predicate_ledger FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_system_only ON public.breeze_policy_predicate_ledger;
CREATE POLICY breeze_system_only ON public.breeze_policy_predicate_ledger
  USING (public.breeze_current_scope() = 'system')
  WITH CHECK (public.breeze_current_scope() = 'system');

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    REVOKE ALL ON public.breeze_policy_predicate_ledger FROM breeze_app;
  END IF;
END $$;
REVOKE ALL ON public.breeze_policy_predicate_ledger FROM PUBLIC;

-- Second barrier: ensureAppRole.ts grants every public table to breeze_app at
-- boot and re-revokes this one in a later statement, so for a few
-- milliseconds per boot the privilege alone does not hold. A write by any
-- session that logged in as, or has SET ROLE to, breeze_app is refused
-- regardless of grants. session_user is checked too, so a breeze_app session
-- that SET ROLEs to a role it is a member of is still refused.
CREATE OR REPLACE FUNCTION public.breeze_policy_predicate_ledger_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF session_user::text = 'breeze_app' OR current_user::text = 'breeze_app' THEN
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = 'breeze_policy_predicate_ledger is owner-managed; the request role cannot write it';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

REVOKE ALL ON FUNCTION public.breeze_policy_predicate_ledger_write_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS breeze_policy_predicate_ledger_write_guard ON public.breeze_policy_predicate_ledger;
CREATE TRIGGER breeze_policy_predicate_ledger_write_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.breeze_policy_predicate_ledger
  FOR EACH ROW EXECUTE FUNCTION public.breeze_policy_predicate_ledger_write_guard();

DROP TRIGGER IF EXISTS breeze_policy_predicate_ledger_truncate_guard ON public.breeze_policy_predicate_ledger;
CREATE TRIGGER breeze_policy_predicate_ledger_truncate_guard
  BEFORE TRUNCATE ON public.breeze_policy_predicate_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION public.breeze_policy_predicate_ledger_write_guard();

-- ---------------------------------------------------------------------------
-- 3. Policy expression scanner
--
-- breeze_policy_expr_rewrite(expr, form) takes the text of one policy
-- expression, as pg_get_expr returns it under search_path pg_catalog, pg_temp,
-- and switches the org-access calls in it between the two forms:
--   'per_statement': public.breeze_has_org_access(<column>) becomes
--     public.breeze_has_org_access(<column>,
--       (SELECT public.breeze_current_scope()),
--       (SELECT public.breeze_accessible_org_ids())).
--     Calls that already have three arguments pass through.
--   'per_row': a three-argument call whose second and third arguments are
--     those two lookups (spacing and an optional AS <name> aside) becomes
--     public.breeze_has_org_access(<first argument>).
-- Returns NULL when the text holds no call to change. Text outside the
-- replaced calls is copied unchanged.
--
-- One left-to-right pass marks each character as code or as part of a '...'
-- string ('' escape), an E'...' string (backslash escape) or a "..."
-- identifier ("" escape), and pairs the brackets. A call starts only at code:
-- the exact text public.breeze_has_org_access( not preceded by a letter,
-- digit, _, $, . or ". Its arguments are split at commas outside any bracket.
-- Plain '...' strings read a backslash as an ordinary character, as they do
-- with standard_conforming_strings on.
--
-- Raises SQLSTATE PPU01, and returns no text, when a one-argument call's
-- argument is not a column reference (the message ends with the argument),
-- or when the text holds dollar quoting, a comment, an unterminated string or
-- identifier, or unbalanced brackets.
--
-- The body holds no backslash, so it reads the same under any
-- standard_conforming_strings setting: [.] [(] [)] stand for the escaped
-- characters, and chr(92) is the backslash.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.breeze_policy_expr_rewrite(expr text, form text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  call_token   constant text    := 'public.breeze_has_org_access(';
  token_len    constant integer := length('public.breeze_has_org_access(');
  backslash    constant text    := chr(92);
  column_ref   constant text    :=
    '^("([^"]|"")+"|[a-z_][a-z0-9_$]*)([.]("([^"]|"")+"|[a-z_][a-z0-9_$]*))?$';
  scope_lookup constant text    :=
    '^[(]SELECT public[.]breeze_current_scope[(][)]( AS [a-z_][a-z0-9_]*)?[)]$';
  orgs_lookup  constant text    :=
    '^[(]SELECT public[.]breeze_accessible_org_ids[(][)]( AS [a-z_][a-z0-9_]*)?[)]$';
  ch          text[];
  n           integer;
  is_code     boolean[];
  close_at    integer[];
  open_stack  integer[] := '{}';
  depth       integer := 0;
  i           integer;
  j           integer;
  k           integer;
  c           text;
  e_string    boolean;
  open_at     integer;
  arg_start   integer;
  args        text[];
  arg         text;
  scope_arg   text;
  orgs_arg    text;
  replacement text;
  result      text := '';
  copied_to   integer := 0;
  changed     boolean := false;
BEGIN
  IF form IS NULL OR form NOT IN ('per_statement', 'per_row') THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = format('breeze_policy_expr_rewrite: form must be per_statement or per_row, not %L', form);
  END IF;
  IF expr IS NULL THEN
    RETURN NULL;
  END IF;

  ch := string_to_array(expr, NULL);
  n := coalesce(array_length(ch, 1), 0);
  is_code := array_fill(true, ARRAY[n]);
  close_at := array_fill(NULL::integer, ARRAY[n]);

  -- Pass 1: mark strings and quoted identifiers, refuse what cannot be read
  -- safely, and pair the brackets.
  i := 1;
  <<lex>>
  WHILE i <= n LOOP
    c := ch[i];
    IF c = '''' OR c = '"' THEN
      -- E'...' when the quote follows a lone E (the E is not the end of a
      -- longer word).
      e_string := c = '''' AND i > 1 AND ch[i - 1] IN ('E', 'e')
        AND (i = 2 OR NOT (ch[i - 2] ~ '[A-Za-z0-9_$]' OR ascii(ch[i - 2]) > 127));
      j := i + 1;
      LOOP
        IF j > n THEN
          RAISE EXCEPTION USING
            ERRCODE = 'PPU01',
            MESSAGE = 'breeze_policy_expr_rewrite: unterminated string or quoted identifier';
        END IF;
        IF e_string AND ch[j] = backslash THEN
          j := j + 2;
          CONTINUE;
        END IF;
        IF ch[j] = c THEN
          IF j < n AND ch[j + 1] = c THEN
            j := j + 2;
            CONTINUE;
          END IF;
          EXIT;
        END IF;
        j := j + 1;
      END LOOP;
      FOR k IN i..j LOOP
        is_code[k] := false;
      END LOOP;
      i := j + 1;
      CONTINUE lex;
    ELSIF c = '$' THEN
      -- A $ inside a word that starts with a letter or _ belongs to an
      -- identifier. Any other $ starts dollar quoting (or a parameter).
      k := i - 1;
      WHILE k >= 1 AND is_code[k] AND (ch[k] ~ '[A-Za-z0-9_$]' OR ascii(ch[k]) > 127) LOOP
        k := k - 1;
      END LOOP;
      IF k = i - 1 OR NOT (ch[k + 1] ~ '[A-Za-z_]' OR ascii(ch[k + 1]) > 127) THEN
        RAISE EXCEPTION USING
          ERRCODE = 'PPU01',
          MESSAGE = 'breeze_policy_expr_rewrite: dollar quoting is not supported';
      END IF;
    ELSIF (c = '-' AND i < n AND ch[i + 1] = '-') OR (c = '/' AND i < n AND ch[i + 1] = '*') THEN
      RAISE EXCEPTION USING
        ERRCODE = 'PPU01',
        MESSAGE = 'breeze_policy_expr_rewrite: comments are not supported';
    ELSIF c = '(' OR c = '[' THEN
      depth := depth + 1;
      open_stack[depth] := i;
    ELSIF c = ')' OR c = ']' THEN
      IF depth = 0
         OR (c = ')' AND ch[open_stack[depth]] <> '(')
         OR (c = ']' AND ch[open_stack[depth]] <> '[') THEN
        RAISE EXCEPTION USING
          ERRCODE = 'PPU01',
          MESSAGE = 'breeze_policy_expr_rewrite: unbalanced brackets';
      END IF;
      close_at[open_stack[depth]] := i;
      depth := depth - 1;
    END IF;
    i := i + 1;
  END LOOP;
  IF depth > 0 THEN
    RAISE EXCEPTION USING
      ERRCODE = 'PPU01',
      MESSAGE = 'breeze_policy_expr_rewrite: unbalanced brackets';
  END IF;

  -- Pass 2: find each call in code and replace the whole call when it
  -- converts. A call that does not convert is kept, and the scan continues
  -- inside its arguments.
  i := 1;
  <<calls>>
  WHILE i <= n - token_len + 1 LOOP
    IF is_code[i] AND ch[i] = 'p'
       AND (i = 1 OR NOT (ch[i - 1] ~ '[A-Za-z0-9_$."]' OR ascii(ch[i - 1]) > 127))
       AND array_to_string(ch[i:(i + token_len - 1)], '') = call_token THEN
      open_at := i + token_len - 1;
      args := '{}';
      arg_start := open_at + 1;
      k := open_at + 1;
      WHILE k < close_at[open_at] LOOP
        IF is_code[k] AND (ch[k] = '(' OR ch[k] = '[') THEN
          k := close_at[k] + 1;
          CONTINUE;
        END IF;
        IF is_code[k] AND ch[k] = ',' THEN
          args := args || array_to_string(ch[arg_start:(k - 1)], '');
          arg_start := k + 1;
        END IF;
        k := k + 1;
      END LOOP;
      args := args || array_to_string(ch[arg_start:(close_at[open_at] - 1)], '');

      replacement := NULL;
      IF form = 'per_statement' AND cardinality(args) = 1 THEN
        arg := regexp_replace(args[1], '^[[:space:]]+|[[:space:]]+$', '', 'g');
        IF arg !~ column_ref THEN
          RAISE EXCEPTION USING
            ERRCODE = 'PPU01',
            MESSAGE = 'breeze_policy_expr_rewrite: public.breeze_has_org_access argument is not a column reference: ' || arg;
        END IF;
        replacement := 'public.breeze_has_org_access(' || arg
          || ', (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids()))';
      ELSIF form = 'per_row' AND cardinality(args) = 3 THEN
        scope_arg := regexp_replace(regexp_replace(args[2], '^[[:space:]]+|[[:space:]]+$', '', 'g'), '[[:space:]]+', ' ', 'g');
        scope_arg := replace(replace(scope_arg, '( ', '('), ' )', ')');
        orgs_arg := regexp_replace(regexp_replace(args[3], '^[[:space:]]+|[[:space:]]+$', '', 'g'), '[[:space:]]+', ' ', 'g');
        orgs_arg := replace(replace(orgs_arg, '( ', '('), ' )', ')');
        IF scope_arg ~ scope_lookup AND orgs_arg ~ orgs_lookup THEN
          arg := regexp_replace(args[1], '^[[:space:]]+|[[:space:]]+$', '', 'g');
          replacement := 'public.breeze_has_org_access('
            || coalesce(public.breeze_policy_expr_rewrite(arg, 'per_row'), arg) || ')';
        END IF;
      END IF;

      IF replacement IS NOT NULL THEN
        result := result || array_to_string(ch[(copied_to + 1):(i - 1)], '') || replacement;
        copied_to := close_at[open_at];
        changed := true;
        i := copied_to + 1;
      ELSE
        i := open_at + 1;
      END IF;
      CONTINUE calls;
    END IF;
    i := i + 1;
  END LOOP;

  IF NOT changed THEN
    RETURN NULL;
  END IF;
  RETURN result || array_to_string(ch[(copied_to + 1):n], '');
END;
$fn$;

REVOKE ALL ON FUNCTION public.breeze_policy_expr_rewrite(text, text) FROM PUBLIC;
