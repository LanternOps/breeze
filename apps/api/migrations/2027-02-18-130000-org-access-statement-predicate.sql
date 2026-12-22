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
-- text between the two call forms (section 3), and the owner-only function
-- that applies the scanner to a table's policies and verifies the stored
-- result, with a count of the policies left in the one-argument form
-- (section 4), and a procedure that applies that function table by table,
-- one table per transaction (section 5). Nothing here converts a policy when
-- the file is applied.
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
-- text as it was before the latest conversion to the three-argument call
-- (deparsed under a pinned search path), a hex sha256 of the text as stored after the change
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
-- replaced calls is copied unchanged. 'per_row' does not check the first
-- argument, so it may produce a one-argument call that 'per_statement' would
-- refuse (a first argument that is not a plain column reference).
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

-- ---------------------------------------------------------------------------
-- 4. Policy rewriter and remaining count
--
-- breeze_policy_predicates_set(target, form) switches the policies on one
-- table between the two call forms and returns how many policies it changed.
-- 'per_statement' converts policies that depend on the one-argument helper;
-- 'per_row' converts policies that depend on the three-argument one. It
-- commits nothing and is not called when this file is applied.
--
-- It runs only in a READ COMMITTED transaction and raises SQLSTATE 25000
-- otherwise: the reads after the lock must see every policy change committed
-- before the lock was granted, and under REPEATABLE READ or SERIALIZABLE they
-- would read the transaction's earlier snapshot.
--
--   1. No policy on target depends on the source function: return 0 without
--      taking a lock.
--   2. LOCK TABLE ONLY target IN ACCESS EXCLUSIVE MODE, under the caller's
--      lock_timeout. A partition or a partitioned parent is its own target.
--   3. Re-read the dependent policies under the lock, with pg_get_expr under
--      search_path pg_catalog, pg_temp.
--   4. Rewrite USING and WITH CHECK separately with the scanner above. Only
--      a slot whose text changed is sent to ALTER POLICY; an absent slot
--      stays absent. A policy the scanner refuses (PPU01) is left as it is
--      and recorded as unsupported_argument (under per_row, a ledger row
--      that records a conversion, one with a hash, is left as it is); the
--      others still convert.
--   5. Read the stored text back and require that the policy no longer
--      depends on the source function, does depend on the target function,
--      and that reverse(stored) equals reverse(original), where reverse(x) is
--      coalesce(breeze_policy_expr_rewrite(x, 'per_row'), x). Otherwise raise
--      PPV01, which undoes every change made to the table by this call. A
--      stored text the scanner refuses to read back also raises PPV01.
--   6. Record the policy in the ledger. Every per_statement conversion
--      records as original_* the text it read before its ALTER POLICY, so a
--      policy that a later migration drops and creates again with new text
--      records that new text when it is converted again. per_row leaves
--      original_* as it is.
--
-- 'per_row' installs the reverse of the text stored now and never text read
-- from the ledger. When the ledger has a row for a policy, the reverse of the
-- current text must equal the reverse of its original_* (so an original that
-- already mixed both call forms can be restored) and the hash of the current
-- text must equal installed_hash; otherwise it raises PPC01 and changes
-- nothing. Ledger text is only compared, and a current or original text the
-- scanner refuses to read counts as a mismatch. Only the scanner's PPU01 is
-- translated this way; any other error propagates.
--
-- The ledger is owner-only with forced row security, so the function elects
-- system scope for its ledger reads and writes and restores the caller's
-- value before it returns.
--
-- breeze_policy_predicates_remaining(tables) counts the policies, on any
-- kind of relation, that still depend on the one-argument helper.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.breeze_policy_predicates_set(target regclass, form text)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  one_arg     constant oid := 'public.breeze_has_org_access(uuid)'::regprocedure;
  three_arg   constant oid := 'public.breeze_has_org_access(uuid,text,uuid[])'::regprocedure;
  source_fn   oid;
  target_fn   oid;
  prev_scope  text := current_setting('breeze.scope', true);
  rel_schema  text;
  rel_name    text;
  pol         record;
  led         record;
  new_qual    text;
  new_check   text;
  stored      record;
  unsupported boolean;
  conflict    boolean;
  refusal     text;
  cur_qual    text;
  cur_check   text;
  orig_qual   text;
  orig_check  text;
  changed     integer := 0;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION USING
      ERRCODE = '25000',
      MESSAGE = 'breeze_policy_predicates_set must run in a READ COMMITTED transaction';
  END IF;
  IF form IS NULL OR form NOT IN ('per_statement', 'per_row') THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = format('breeze_policy_predicates_set: form must be per_statement or per_row, not %L', form);
  END IF;
  IF target IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'breeze_policy_predicates_set: target must not be NULL';
  END IF;

  IF form = 'per_statement' THEN
    source_fn := one_arg;
    target_fn := three_arg;
  ELSE
    source_fn := three_arg;
    target_fn := one_arg;
  END IF;

  -- 1. Catalog rows only: nothing here opens or locks the table.
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_policy p
      JOIN pg_catalog.pg_depend d
        ON d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = p.oid
     WHERE p.polrelid = target
       AND d.refclassid = 'pg_catalog.pg_proc'::regclass
       AND d.refobjid = source_fn
  ) THEN
    RETURN 0;
  END IF;

  -- 2.
  EXECUTE format('LOCK TABLE ONLY %s IN ACCESS EXCLUSIVE MODE', target);

  SELECT n.nspname, c.relname INTO rel_schema, rel_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE c.oid = target;

  PERFORM set_config('breeze.scope', 'system', true);

  -- 3. The ledger checks for per_row run over every dependent policy before
  -- any policy is altered.
  IF form = 'per_row' THEN
    FOR pol IN
      SELECT p.polname,
             pg_get_expr(p.polqual, p.polrelid) AS qual,
             pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
        FROM pg_catalog.pg_policy p
       WHERE p.polrelid = target
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_depend d
            WHERE d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = p.oid
              AND d.refclassid = 'pg_catalog.pg_proc'::regclass AND d.refobjid = source_fn)
       ORDER BY p.polname
    LOOP
      SELECT l.original_qual, l.original_with_check, l.installed_hash INTO led
        FROM public.breeze_policy_predicate_ledger l
       WHERE l.table_schema = rel_schema AND l.table_name = rel_name AND l.policy_name = pol.polname;
      IF NOT FOUND THEN
        CONTINUE;
      END IF;
      conflict := false;
      refusal := NULL;
      BEGIN
        cur_qual := coalesce(public.breeze_policy_expr_rewrite(pol.qual, 'per_row'), pol.qual);
        cur_check := coalesce(public.breeze_policy_expr_rewrite(pol.with_check, 'per_row'), pol.with_check);
        orig_qual := coalesce(public.breeze_policy_expr_rewrite(led.original_qual, 'per_row'), led.original_qual);
        orig_check := coalesce(public.breeze_policy_expr_rewrite(led.original_with_check, 'per_row'), led.original_with_check);
      EXCEPTION WHEN SQLSTATE 'PPU01' THEN
        conflict := true;
        refusal := SQLERRM;
      END;
      IF conflict
         OR cur_qual IS DISTINCT FROM orig_qual
         OR cur_check IS DISTINCT FROM orig_check
         OR encode(sha256(convert_to(coalesce(pol.qual, '') || chr(31) || coalesce(pol.with_check, ''), 'UTF8')), 'hex')
              IS DISTINCT FROM led.installed_hash
      THEN
        IF refusal IS NOT NULL THEN
          RAISE EXCEPTION USING
            ERRCODE = 'PPC01',
            MESSAGE = format('breeze_policy_predicates_set: policy %I on %s changed since it was converted; it was not restored',
                             pol.polname, target),
            DETAIL = refusal;
        END IF;
        RAISE EXCEPTION USING
          ERRCODE = 'PPC01',
          MESSAGE = format('breeze_policy_predicates_set: policy %I on %s changed since it was converted; it was not restored',
                           pol.polname, target);
      END IF;
    END LOOP;
  END IF;

  FOR pol IN
    SELECT p.oid AS policy_oid,
           p.polname,
           pg_get_expr(p.polqual, p.polrelid) AS qual,
           pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
      FROM pg_catalog.pg_policy p
     WHERE p.polrelid = target
       AND EXISTS (
         SELECT 1 FROM pg_catalog.pg_depend d
          WHERE d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = p.oid
            AND d.refclassid = 'pg_catalog.pg_proc'::regclass AND d.refobjid = source_fn)
     ORDER BY p.polname
  LOOP
    -- 4.
    unsupported := false;
    BEGIN
      new_qual := public.breeze_policy_expr_rewrite(pol.qual, form);
      new_check := public.breeze_policy_expr_rewrite(pol.with_check, form);
    EXCEPTION WHEN SQLSTATE 'PPU01' THEN
      unsupported := true;
    END;

    IF unsupported OR (new_qual IS NULL AND new_check IS NULL) THEN
      -- Nothing the scanner can change. The policy keeps its text.
      INSERT INTO public.breeze_policy_predicate_ledger AS l
        (table_schema, table_name, policy_name, state, attempts, last_sqlstate, updated_at)
      VALUES (rel_schema, rel_name, pol.polname, 'unsupported_argument', 1,
              CASE WHEN unsupported THEN 'PPU01' END, now())
      ON CONFLICT (table_schema, table_name, policy_name) DO UPDATE
        SET state = EXCLUDED.state,
            attempts = l.attempts + 1,
            last_sqlstate = EXCLUDED.last_sqlstate,
            updated_at = EXCLUDED.updated_at
        WHERE form <> 'per_row' OR l.installed_hash IS NULL;
      CONTINUE;
    END IF;

    IF new_qual IS NOT NULL AND new_check IS NOT NULL THEN
      EXECUTE format('ALTER POLICY %I ON %s USING (%s) WITH CHECK (%s)', pol.polname, target, new_qual, new_check);
    ELSIF new_qual IS NOT NULL THEN
      EXECUTE format('ALTER POLICY %I ON %s USING (%s)', pol.polname, target, new_qual);
    ELSE
      EXECUTE format('ALTER POLICY %I ON %s WITH CHECK (%s)', pol.polname, target, new_check);
    END IF;

    -- 5.
    SELECT pg_get_expr(p.polqual, p.polrelid) AS qual,
           pg_get_expr(p.polwithcheck, p.polrelid) AS with_check,
           EXISTS (
             SELECT 1 FROM pg_catalog.pg_depend d
              WHERE d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = p.oid
                AND d.refclassid = 'pg_catalog.pg_proc'::regclass AND d.refobjid = source_fn) AS on_source,
           EXISTS (
             SELECT 1 FROM pg_catalog.pg_depend d
              WHERE d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = p.oid
                AND d.refclassid = 'pg_catalog.pg_proc'::regclass AND d.refobjid = target_fn) AS on_target
      INTO stored
      FROM pg_catalog.pg_policy p
     WHERE p.oid = pol.policy_oid;

    IF NOT FOUND OR stored.on_source OR NOT stored.on_target THEN
      RAISE EXCEPTION USING
        ERRCODE = 'PPV01',
        MESSAGE = format('breeze_policy_predicates_set: stored text of policy %I on %s did not verify; no policy on the table was changed',
                         pol.polname, target);
    END IF;
    BEGIN
      cur_qual := coalesce(public.breeze_policy_expr_rewrite(stored.qual, 'per_row'), stored.qual);
      cur_check := coalesce(public.breeze_policy_expr_rewrite(stored.with_check, 'per_row'), stored.with_check);
      orig_qual := coalesce(public.breeze_policy_expr_rewrite(pol.qual, 'per_row'), pol.qual);
      orig_check := coalesce(public.breeze_policy_expr_rewrite(pol.with_check, 'per_row'), pol.with_check);
    EXCEPTION WHEN SQLSTATE 'PPU01' THEN
      RAISE EXCEPTION USING
        ERRCODE = 'PPV01',
        MESSAGE = format('breeze_policy_predicates_set: stored text of policy %I on %s did not verify; no policy on the table was changed',
                         pol.polname, target),
        DETAIL = SQLERRM;
    END;
    IF cur_qual IS DISTINCT FROM orig_qual OR cur_check IS DISTINCT FROM orig_check THEN
      RAISE EXCEPTION USING
        ERRCODE = 'PPV01',
        MESSAGE = format('breeze_policy_predicates_set: stored text of policy %I on %s did not verify; no policy on the table was changed',
                         pol.polname, target);
    END IF;

    -- 6.
    INSERT INTO public.breeze_policy_predicate_ledger AS l
      (table_schema, table_name, policy_name, state, original_qual, original_with_check,
       installed_hash, attempts, last_sqlstate, updated_at)
    VALUES (rel_schema, rel_name, pol.polname, form,
            CASE WHEN form = 'per_statement' THEN pol.qual END,
            CASE WHEN form = 'per_statement' THEN pol.with_check END,
            encode(sha256(convert_to(coalesce(stored.qual, '') || chr(31) || coalesce(stored.with_check, ''), 'UTF8')), 'hex'),
            1, NULL, now())
    ON CONFLICT (table_schema, table_name, policy_name) DO UPDATE
      SET state = EXCLUDED.state,
          original_qual = CASE WHEN form = 'per_statement'
                               THEN EXCLUDED.original_qual ELSE l.original_qual END,
          original_with_check = CASE WHEN form = 'per_statement'
                                     THEN EXCLUDED.original_with_check ELSE l.original_with_check END,
          installed_hash = EXCLUDED.installed_hash,
          attempts = l.attempts + 1,
          last_sqlstate = NULL,
          updated_at = EXCLUDED.updated_at;

    changed := changed + 1;
  END LOOP;

  PERFORM set_config('breeze.scope', coalesce(prev_scope, ''), true);
  RETURN changed;
END;
$fn$;

REVOKE ALL ON FUNCTION public.breeze_policy_predicates_set(regclass, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.breeze_policy_predicates_remaining(p_tables regclass[] DEFAULT NULL)
RETURNS integer
LANGUAGE sql
STABLE
AS $fn$
  SELECT count(DISTINCT p.oid)::integer
    FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_depend d
      ON d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass AND d.objid = p.oid
   WHERE d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
     AND d.refobjid = 'public.breeze_has_org_access(pg_catalog.uuid)'::pg_catalog.regprocedure
     AND (p_tables IS NULL OR p.polrelid = ANY (p_tables::pg_catalog.oid[]))
$fn$;

REVOKE ALL ON FUNCTION public.breeze_policy_predicates_remaining(regclass[]) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 5. Converge procedure
--
-- CALL public.breeze_policy_predicates_converge(tables, form, budget,
-- max_tables) applies breeze_policy_predicates_set to one table per
-- transaction. tables NULL means every relation with a policy that depends on
-- the source function for form (the one-argument helper for 'per_statement',
-- the three-argument one for 'per_row'). Nothing calls it when this file is
-- applied.
--
-- It commits, so it has no SET clause. Instead its first statement sets
-- search_path to pg_catalog, pg_temp for the transaction, so no type,
-- operator or function it uses can be shadowed by the caller's path; it
-- also names every object with its schema, and runs with the caller's
-- rights.
--
-- Each iteration sets that search_path, system scope and a 250 ms
-- lock_timeout (all transaction-local, so they are set again after every
-- COMMIT), re-reads the catalog for the next table in regclass text order
-- that still has a dependent policy, is in schema public and is not a
-- temporary relation (an unlogged one is attempted), lies in tables and was
-- not attempted in this pass, and then, inside its own exception block:
--   0. without the table lock, reads the USING and WITH CHECK text of each
--      dependent policy with pg_get_expr (which opens the table in ACCESS
--      SHARE mode for the moment of the read; that can wait, up to the
--      iteration's 250 ms lock_timeout, behind an ACCESS EXCLUSIVE holder
--      and also behind a queued ACCESS EXCLUSIVE request, and a wait that
--      ends in 55P03 is recorded as lock_skipped like the lock steps below)
--      and runs the scanner on it for form, as the rewriter would, catching
--      only its PPU01 per policy. A table dropped meanwhile reads back as no
--      text. If no policy would get a changed text, the table is not locked:
--      each policy the scanner refused gets ledger state
--      unsupported_argument with SQLSTATE PPU01 (a new row with attempts 1,
--      a row in another state attempts + 1, a row already in that state
--      keeps its attempts; original text and hash are never written here;
--      under per_row a row that records a conversion, one with a hash, is
--      left as it is), and steps 1 to 4 are left out. The table can change
--      between this read and the lock; the rewriter reads it again under the
--      lock;
--   1. LOCK TABLE ONLY ... IN ACCESS EXCLUSIVE MODE NOWAIT;
--   2. on SQLSTATE 55P03, sleeps 0.1 s and tries once more under the 250 ms
--      lock_timeout;
--   3. on 55P03 again, sleeps 0.2 s and makes one last 250 ms attempt;
--   4. calls breeze_policy_predicates_set(table, form).
-- Every attempted table is counted once: converted when the call changed at
-- least one policy, otherwise skipped, with a NOTICE (a table on which the
-- rewriter changed no policy gets no ledger write from here). An error in
-- those steps, including a cancelled statement (57014), undoes the table's
-- changes and is recorded: each policy on the table still depending on the
-- source function gets ledger state lock_skipped (55P03), verify_failed
-- (PPV01), conflict (PPC01) or error (anything else), attempts + 1 and the
-- SQLSTATE. Only those columns
-- and updated_at are written; a new row has no original text and no hash.
-- Each skip is sent as a NOTICE with its SQLSTATE and message, and a skip
-- that cannot be recorded is sent as a NOTICE too. The COMMIT that ends the
-- table's transaction is outside the exception block. A table is attempted
-- at most once per pass.
--
-- The exclusive lock on a table is held for the rewriter's work, which can
-- itself wait, each wait bounded by the iteration's lock_timeout: once for
-- each table that a policy's subquery reads when ALTER POLICY parses the
-- new text, and once on the table's ledger rows. Readers of the table can
-- therefore wait longer than the two timed lock attempts alone.
--
-- The pass stops when no table is left, when p_max_tables tables were
-- attempted, after a cancelled statement (in a table's steps or while its
-- skip is recorded), when the catalog read for the next table fails (sent
-- as a NOTICE), or, after at least one table, when more than p_budget has
-- passed since the call began. It ends with a NOTICE
-- giving the number of tables converted, skipped and still holding a
-- dependent policy among those the next-table read can visit (or saying
-- that last number could not be read), then
-- puts the caller's search_path, scope and lock_timeout back. No error in
-- that work leaves the CALL.
--
-- A statement cancel, or a statement_timeout set for the whole CALL, that
-- lands outside those handled blocks (for example between a COMMIT and the
-- next iteration's first statement, during a COMMIT, or during the final
-- restores) does raise out of the CALL. The tables already committed stay
-- converted. A caller that must not fail on it has to allow for that
-- itself.
--
-- It must be called on its own, outside a transaction block: inside one,
-- its first COMMIT fails with PostgreSQL's invalid transaction termination
-- error. In a session whose transactions are not READ COMMITTED it sends one
-- NOTICE and returns without attempting a table.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE PROCEDURE public.breeze_policy_predicates_converge(
  p_tables regclass[] DEFAULT NULL,
  p_form text DEFAULT 'per_statement',
  p_budget interval DEFAULT interval '60 seconds',
  p_max_tables integer DEFAULT NULL)
LANGUAGE plpgsql
SECURITY INVOKER
AS $fn$
DECLARE
  prev_path      constant pg_catalog.text := pg_catalog.current_setting('search_path');
  prev_scope     constant pg_catalog.text := pg_catalog.current_setting('breeze.scope', true);
  prev_timeout   constant pg_catalog.text := pg_catalog.current_setting('lock_timeout');
  started        constant pg_catalog.timestamptz := pg_catalog.clock_timestamp();
  one_arg        constant pg_catalog.oid :=
    'public.breeze_has_org_access(pg_catalog.uuid)'::pg_catalog.regprocedure;
  three_arg      constant pg_catalog.oid :=
    'public.breeze_has_org_access(pg_catalog.uuid,pg_catalog.text,pg_catalog.uuid[])'::pg_catalog.regprocedure;
  source_fn      pg_catalog.oid;
  attempted      pg_catalog.oid[] := '{}';
  t              pg_catalog.regclass;
  changed        pg_catalog.int4;
  converted      pg_catalog.int4 := 0;
  skipped        pg_catalog.int4 := 0;
  left_over      pg_catalog.int4;
  count_code     pg_catalog.text;
  count_message  pg_catalog.text;
  failed_code    pg_catalog.text;
  failed_message pg_catalog.text;
  failed_state   pg_catalog.text;
  cancelled      boolean := false;
  pol            record;
  new_qual       pg_catalog.text;
  new_check      pg_catalog.text;
  can_change     boolean;
  refused        pg_catalog.name[];
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);

  IF p_form IS NULL OR p_form NOT IN ('per_statement', 'per_row') THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = pg_catalog.format('breeze_policy_predicates_converge: form must be per_statement or per_row, not %L', p_form);
  END IF;
  IF p_budget IS NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'breeze_policy_predicates_converge: budget must not be NULL';
  END IF;
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE NOTICE 'breeze_policy_predicates_converge must run in a read committed session; no table was converted';
    PERFORM pg_catalog.set_config('search_path', prev_path, true);
    RETURN;
  END IF;

  IF p_form = 'per_statement' THEN
    source_fn := one_arg;
  ELSE
    source_fn := three_arg;
  END IF;

  LOOP
    PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
    PERFORM pg_catalog.set_config('breeze.scope', 'system', true);
    PERFORM pg_catalog.set_config('lock_timeout', '250ms', true);

    EXIT WHEN p_max_tables IS NOT NULL AND pg_catalog.cardinality(attempted) >= p_max_tables;
    EXIT WHEN pg_catalog.cardinality(attempted) > 0 AND pg_catalog.clock_timestamp() - started > p_budget;

    t := NULL;
    BEGIN
      SELECT c.oid::pg_catalog.regclass INTO t
        FROM pg_catalog.pg_class c
       WHERE (p_tables IS NULL OR c.oid = ANY (p_tables::pg_catalog.oid[]))
         AND c.relpersistence <> 't'
         AND c.relnamespace = 'public'::pg_catalog.regnamespace::pg_catalog.oid
         AND NOT (c.oid = ANY (attempted))
         AND EXISTS (
           SELECT 1
             FROM pg_catalog.pg_policy p
             JOIN pg_catalog.pg_depend d
               ON d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass AND d.objid = p.oid
            WHERE p.polrelid = c.oid
              AND d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
              AND d.refobjid = source_fn)
       ORDER BY c.oid::pg_catalog.regclass::pg_catalog.text
       LIMIT 1;
    EXCEPTION WHEN query_canceled OR OTHERS THEN
      RAISE NOTICE 'breeze_policy_predicates_converge: stopped; the next table could not be read (SQLSTATE %: %)',
        SQLSTATE, SQLERRM;
      EXIT;
    END;
    EXIT WHEN t IS NULL;
    attempted := pg_catalog.array_append(attempted, t::pg_catalog.oid);

    changed := 0;
    can_change := false;
    refused := '{}';
    failed_code := NULL;
    failed_message := NULL;
    BEGIN
      -- 0. Read without the table lock: would the scanner change any policy?
      FOR pol IN
        SELECT p.polname,
               pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual,
               pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
          FROM pg_catalog.pg_policy p
         WHERE p.polrelid = t
           AND EXISTS (
             SELECT 1 FROM pg_catalog.pg_depend d
              WHERE d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass AND d.objid = p.oid
                AND d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
                AND d.refobjid = source_fn)
         ORDER BY p.polname
      LOOP
        BEGIN
          new_qual := public.breeze_policy_expr_rewrite(pol.qual, p_form);
          new_check := public.breeze_policy_expr_rewrite(pol.with_check, p_form);
          IF new_qual IS NOT NULL OR new_check IS NOT NULL THEN
            can_change := true;
          END IF;
        EXCEPTION WHEN SQLSTATE 'PPU01' THEN
          refused := pg_catalog.array_append(refused, pol.polname);
        END;
        EXIT WHEN can_change;
      END LOOP;

      IF can_change THEN
        BEGIN
          EXECUTE pg_catalog.format('LOCK TABLE ONLY %s IN ACCESS EXCLUSIVE MODE NOWAIT', t);
        EXCEPTION WHEN lock_not_available THEN
          PERFORM pg_catalog.pg_sleep(0.1);
          PERFORM pg_catalog.set_config('lock_timeout', '250ms', true);
          BEGIN
            EXECUTE pg_catalog.format('LOCK TABLE ONLY %s IN ACCESS EXCLUSIVE MODE', t);
          EXCEPTION WHEN lock_not_available THEN
            PERFORM pg_catalog.pg_sleep(0.2);
            EXECUTE pg_catalog.format('LOCK TABLE ONLY %s IN ACCESS EXCLUSIVE MODE', t);
          END;
        END;
        changed := public.breeze_policy_predicates_set(t, p_form);
      ELSE
        -- A row already recorded as unsupported_argument keeps its attempts.
        INSERT INTO public.breeze_policy_predicate_ledger AS l
          (table_schema, table_name, policy_name, state, attempts, last_sqlstate, updated_at)
        SELECT n.nspname, c.relname, r.polname, 'unsupported_argument', 1, 'PPU01', pg_catalog.now()
          FROM pg_catalog.unnest(refused) AS r(polname)
          CROSS JOIN pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE c.oid = t
        ON CONFLICT (table_schema, table_name, policy_name) DO UPDATE
          SET state = EXCLUDED.state,
              attempts = CASE WHEN l.state = 'unsupported_argument' THEN l.attempts ELSE l.attempts + 1 END,
              last_sqlstate = EXCLUDED.last_sqlstate,
              updated_at = EXCLUDED.updated_at
          WHERE (l.state IS DISTINCT FROM 'unsupported_argument'
                 OR l.last_sqlstate IS DISTINCT FROM 'PPU01')
            AND (p_form <> 'per_row' OR l.installed_hash IS NULL);
      END IF;
    EXCEPTION
      WHEN query_canceled THEN
        failed_code := SQLSTATE;
        failed_message := SQLERRM;
        cancelled := true;
      WHEN OTHERS THEN
        failed_code := SQLSTATE;
        failed_message := SQLERRM;
    END;

    IF failed_code IS NULL AND changed > 0 THEN
      converted := converted + 1;
    ELSIF failed_code IS NULL AND NOT can_change THEN
      skipped := skipped + 1;
      RAISE NOTICE 'breeze_policy_predicates_converge: skipped %; no policy on it can be changed', t;
    ELSIF failed_code IS NULL THEN
      -- The rewriter changed no policy on the table.
      skipped := skipped + 1;
      RAISE NOTICE 'breeze_policy_predicates_converge: skipped %; the rewriter changed no policy', t;
    ELSE
      skipped := skipped + 1;
      failed_state := CASE failed_code
                        WHEN '55P03' THEN 'lock_skipped'
                        WHEN 'PPV01' THEN 'verify_failed'
                        WHEN 'PPC01' THEN 'conflict'
                        ELSE 'error'
                      END;
      RAISE NOTICE 'breeze_policy_predicates_converge: skipped % (SQLSTATE %: %); a later pass retries it',
        t, failed_code, failed_message;
      BEGIN
        PERFORM pg_catalog.set_config('breeze.scope', 'system', true);
        INSERT INTO public.breeze_policy_predicate_ledger AS l
          (table_schema, table_name, policy_name, state, attempts, last_sqlstate, updated_at)
        SELECT n.nspname, c.relname, p.polname, failed_state, 1, failed_code, pg_catalog.now()
          FROM pg_catalog.pg_policy p
          JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE p.polrelid = t
           AND EXISTS (
             SELECT 1 FROM pg_catalog.pg_depend d
              WHERE d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass AND d.objid = p.oid
                AND d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
                AND d.refobjid = source_fn)
        ON CONFLICT (table_schema, table_name, policy_name) DO UPDATE
          SET state = EXCLUDED.state,
              attempts = l.attempts + 1,
              last_sqlstate = EXCLUDED.last_sqlstate,
              updated_at = EXCLUDED.updated_at;
      EXCEPTION
        WHEN query_canceled THEN
          cancelled := true;
          RAISE NOTICE 'breeze_policy_predicates_converge: could not record the skip of % in the ledger (SQLSTATE %: %)',
            t, SQLSTATE, SQLERRM;
        WHEN OTHERS THEN
          RAISE NOTICE 'breeze_policy_predicates_converge: could not record the skip of % in the ledger (SQLSTATE %: %)',
            t, SQLSTATE, SQLERRM;
      END;
    END IF;

    COMMIT;
    EXIT WHEN cancelled;
  END LOOP;

  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  PERFORM pg_catalog.set_config('lock_timeout', '250ms', true);
  BEGIN
    -- The same tables the next-table read above can visit.
    SELECT pg_catalog.count(DISTINCT p.polrelid)::pg_catalog.int4 INTO left_over
      FROM pg_catalog.pg_policy p
      JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
      JOIN pg_catalog.pg_depend d
        ON d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass AND d.objid = p.oid
     WHERE d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
       AND d.refobjid = source_fn
       AND (p_tables IS NULL OR c.oid = ANY (p_tables::pg_catalog.oid[]))
       AND c.relpersistence <> 't'
       AND c.relnamespace = 'public'::pg_catalog.regnamespace::pg_catalog.oid;
  EXCEPTION WHEN query_canceled OR OTHERS THEN
    count_code := SQLSTATE;
    count_message := SQLERRM;
  END;

  IF count_code IS NULL THEN
    RAISE NOTICE 'breeze_policy_predicates_converge: % tables converted, % tables skipped, % tables remaining',
      converted, skipped, left_over;
  ELSE
    RAISE NOTICE 'breeze_policy_predicates_converge: % tables converted, % tables skipped; the tables remaining could not be read (SQLSTATE %: %)',
      converted, skipped, count_code, count_message;
  END IF;

  PERFORM pg_catalog.set_config('breeze.scope', coalesce(prev_scope, ''), true);
  PERFORM pg_catalog.set_config('lock_timeout', prev_timeout, true);
  PERFORM pg_catalog.set_config('search_path', prev_path, true);
END;
$fn$;

REVOKE ALL ON PROCEDURE public.breeze_policy_predicates_converge(regclass[], text, interval, integer) FROM PUBLIC;
