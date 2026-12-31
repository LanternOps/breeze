/**
 * Functions that change the tenant context restore it before returning.
 *
 * A tenant policy can evaluate the caller's tenant context once per statement.
 * In that form a statement reads the context when one of its policy checks is
 * first evaluated and keeps it for the rest of the statement; in the
 * one-argument form every row's check reads the context as it is then. If a
 * function called inside a statement changes the context and returns with it
 * changed, the two forms can check the statement's later rows against
 * different contexts (policyPredicateContextLifetime and
 * policyPredicateTriggerContext integration tests pin what each form does).
 * Every shipped function that sets a tenant setting restores it before it
 * returns, so the two forms agree; this test keeps it that way.
 *
 * It reads every migration (apps/api/migrations, then each ee/<extension>/
 * migrations directory, files in name order), keeps the latest definition of
 * each function or procedure (by name and argument count) and drops the ones
 * a later DROP FUNCTION / DROP PROCEDURE removes. For every remaining body
 * that calls set_config on breeze.scope, breeze.org_id,
 * breeze.accessible_org_ids or breeze.accessible_partner_ids it requires:
 *   - the call is transaction-local (third argument `true`);
 *   - walking the body in TEXT ORDER, at every RETURN (not RETURN QUERY or
 *     RETURN NEXT, which do not leave the function) and at the end of the
 *     body, the last value set for each of those settings is a restore: an
 *     expression that names a variable saved from current_setting of the same
 *     setting before the body first sets it.
 * Setting names are compared case-insensitively. Line comments and block
 * comments are removed only outside single-quoted literals, and text inside
 * literals or comments is never read as code.
 *
 * Limits: text order is not control flow. A body that restores in one branch
 * and returns from another branch written later is judged by text position
 * only, and an error path is not examined (an error rolls the transaction-
 * local change back with its statement or savepoint). Bodies created at run
 * time (EXECUTE of a built string), single-quoted bodies, BEGIN ATOMIC
 * bodies, and functions renamed with ALTER FUNCTION are not seen; an E''
 * literal with a backslash-escaped quote is read as ending early. A
 * set_config whose setting name is not a string literal, or a SET statement
 * on one of these settings, is reported rather than judged.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

const TENANT_SETTINGS = ['breeze.scope', 'breeze.org_id', 'breeze.accessible_org_ids', 'breeze.accessible_partner_ids'];

interface FunctionDef { key: string; file: string; body: string }

// Removes line comments and block comments (nested, as PostgreSQL reads them) that
// are not inside a single-quoted literal, so a quote inside a comment never
// opens a literal. A dollar-quoted string (a function body) is processed on
// its own, so its quotes and comments are read in its own context. Line
// breaks are kept.
function stripLineComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'") {
      let j = i + 1;
      while (j < text.length && !(text[j] === "'" && text[j + 1] !== "'")) j += text[j] === "'" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i);
      if (nl < 0) break;
      i = nl;
    } else if (ch === '/' && text[i + 1] === '*') {
      let depth = 0;
      let j = i;
      while (j < text.length) {
        if (text[j] === '/' && text[j + 1] === '*') { depth++; j += 2; continue; }
        if (text[j] === '*' && text[j + 1] === '/') { depth--; j += 2; if (depth === 0) break; continue; }
        j++;
      }
      out += text.slice(i, j).replace(/[^\n]/g, '');
      i = j;
    } else if (ch === '$' && !/\w/.test(text[i - 1] ?? '')) {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(text.slice(i, i + 80));
      const close = tag ? text.indexOf(tag[0], i + tag[0].length) : -1;
      if (tag && close >= 0) {
        out += tag[0] + stripLineComments(text.slice(i + tag[0].length, close)) + tag[0];
        i = close + tag[0].length;
      } else {
        out += ch;
        i++;
      }
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

// Splits a parenthesised argument list at top-level commas. `open` is the
// index of the opening parenthesis; returns the arguments and the index after
// the closing one.
function splitArgs(text: string, open: number): { args: string[]; end: number } {
  const args: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = open + 1;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        args.push(text.slice(start, i).trim());
        return { args: args.filter((a) => a !== ''), end: i + 1 };
      }
    } else if (ch === ',' && depth === 1) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return { args: [], end: text.length };
}

const bareName = (qualified: string) => qualified.replaceAll('"', '').split('.').pop()!.toLowerCase();
const arity = (args: string[]) => args.filter((a) => !/^OUT\s/i.test(a)).length;

const DDL = /\b(?:CREATE(?:\s+OR\s+REPLACE)?\s+(?:FUNCTION|PROCEDURE)|DROP\s+(?:FUNCTION|PROCEDURE)(?:\s+IF\s+EXISTS)?)\s+((?:"?\w+"?\.)?"?\w+"?)/gi;

/** Applies one migration's CREATE and DROP of functions and procedures to `defs`, in text order. */
function applyMigration(defs: Map<string, FunctionDef>, file: string, source: string): void {
  const text = stripLineComments(source);
  DDL.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DDL.exec(text))) {
    const isCreate = /^CREATE/i.test(m[0]);
    let pos = DDL.lastIndex;
    if (isCreate) {
      const open = text.indexOf('(', pos);
      if (open < 0 || text.slice(pos, open).trim() !== '') continue;
      const { args, end } = splitArgs(text, open);
      // The body is the next dollar-quoted string, if no statement ends first.
      const opener = /\$(\w*)\$/g;
      opener.lastIndex = end;
      const o = opener.exec(text);
      const semicolon = text.indexOf(';', end);
      if (!o || (semicolon >= 0 && semicolon < o.index)) continue;
      const close = text.indexOf(o[0], o.index + o[0].length);
      if (close < 0) continue;
      const key = `${bareName(m[1]!)}/${arity(args)}`;
      defs.set(key, { key, file, body: text.slice(o.index + o[0].length, close) });
      DDL.lastIndex = close + o[0].length;
    } else {
      // DROP FUNCTION a(…), b, …;
      const stop = text.indexOf(';', pos);
      let names = text.slice(m.index + m[0].length - m[1]!.length, stop < 0 ? undefined : stop);
      const targets: Array<{ name: string; arity: number | null }> = [];
      while (names.trim() !== '') {
        const nm = /^\s*((?:"?\w+"?\.)?"?\w+"?)\s*/.exec(names);
        if (!nm) break;
        let rest = names.slice(nm[0].length);
        let n: number | null = null;
        if (rest.startsWith('(')) {
          const { args, end } = splitArgs(rest, 0);
          n = arity(args);
          rest = rest.slice(end);
        }
        targets.push({ name: bareName(nm[1]!), arity: n });
        const comma = /^\s*,/.exec(rest);
        if (!comma) break;
        names = rest.slice(comma[0].length);
      }
      for (const { name, arity: n } of targets) {
        for (const key of [...defs.keys()]) {
          if (key === `${name}/${n}` || (n === null && key.startsWith(`${name}/`))) defs.delete(key);
        }
      }
      pos = stop < 0 ? text.length : stop;
      DDL.lastIndex = pos;
    }
  }
}

interface SetConfigCall { index: number; setting: string | null; value: string; local: string }

// The body with the inside of every single-quoted literal blanked (same
// length, same line breaks), so text inside a string (an error hint that
// quotes a set_config call, say) is never read as code.
function maskStrings(body: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (!inString) {
      out += ch;
      if (ch === "'") inString = true;
    } else if (ch === "'" && body[i + 1] === "'") {
      out += '  ';
      i++;
    } else if (ch === "'") {
      out += ch;
      inString = false;
    } else {
      out += ch === '\n' ? ch : ' ';
    }
  }
  return out;
}

function setConfigCalls(body: string): SetConfigCall[] {
  const calls: SetConfigCall[] = [];
  for (const m of maskStrings(body).matchAll(/\bset_config\s*\(/gi)) {
    const { args } = splitArgs(body, m.index + m[0].length - 1);
    const literal = /^'([^']*)'$/.exec(args[0] ?? '');
    calls.push({ index: m.index, setting: literal ? literal[1]!.toLowerCase() : null, value: args[1] ?? '', local: (args[2] ?? '').toLowerCase() });
  }
  return calls;
}

// Variables saved from current_setting(<setting>) BEFORE `before` (the first
// set_config of that setting): `v type := …current_setting('s'…`,
// `v := …current_setting('s'…`, or `SELECT current_setting('s'…) INTO v`. A
// value saved after the switch would restore the switched value.
function savedVariables(body: string, setting: string, before: number): string[] {
  const s = setting.replace('.', '\\.');
  const vars = new Set<string>();
  const assign = new RegExp(String.raw`\b(?!DECLARE\b)(\w+)(?:[ \t]+[\w.]+(?:\([^)]*\))?)*[ \t]*:=[^;]*?\bcurrent_setting\(\s*'${s}'`, 'gi');
  for (const m of body.matchAll(assign)) if (m.index < before) vars.add(m[1]!.toLowerCase());
  const into = new RegExp(String.raw`\bcurrent_setting\(\s*'${s}'[^;]*?\bINTO\s+(\w+)`, 'gi');
  for (const m of body.matchAll(into)) if (m.index < before) vars.add(m[1]!.toLowerCase());
  return [...vars];
}

const lineOf = (body: string, index: number) => body.slice(0, index).split('\n').length;

/** What a function body does with the tenant settings, as text-order findings. */
function bodyFindings(key: string, body: string): string[] {
  const findings: string[] = [];
  const calls = setConfigCalls(body);
  const tenantCalls = calls.filter((c) => c.setting !== null && TENANT_SETTINGS.includes(c.setting));
  for (const c of calls.filter((c) => c.setting === null)) {
    findings.push(`${key}: set_config with a setting name that is not a literal (body line ${lineOf(body, c.index)})`);
  }
  const code = maskStrings(body);
  for (const m of code.matchAll(/\bSET\s+(?:LOCAL\s+|SESSION\s+)?(breeze\.\w+)/gi)) {
    if (TENANT_SETTINGS.includes(m[1]!.toLowerCase())) {
      findings.push(`${key}: SET ${m[1]} statement (body line ${lineOf(body, m.index)})`);
    }
  }
  for (const c of tenantCalls.filter((c) => c.local !== 'true')) {
    findings.push(`${key}: set_config('${c.setting}', …, ${c.local}) is not transaction-local (body line ${lineOf(body, c.index)})`);
  }

  type Event = { index: number; kind: 'set'; setting: string; restore: boolean } | { index: number; kind: 'return' };
  const firstSet = (s: string) => Math.min(...tenantCalls.filter((c) => c.setting === s).map((c) => c.index), body.length);
  const saved = Object.fromEntries(TENANT_SETTINGS.map((s) => [s, savedVariables(body, s, firstSet(s))]));
  const events: Event[] = [
    ...tenantCalls.map((c): Event => ({
      index: c.index,
      kind: 'set',
      setting: c.setting!,
      restore: saved[c.setting!]!.some((v) => new RegExp(String.raw`\b${v}\b`, 'i').test(c.value)),
    })),
    ...[...code.matchAll(/\bRETURN\b(?!\s+(?:QUERY|NEXT)\b)/gi)].map((m): Event => ({ index: m.index, kind: 'return' })),
    { index: body.length, kind: 'return' } as Event,
  ].sort((a, b) => a.index - b.index);

  const changed = new Map<string, string>();
  for (const e of events) {
    if (e.kind === 'set') {
      if (e.restore) changed.delete(e.setting);
      else changed.set(e.setting, `body line ${lineOf(body, e.index)}`);
    } else {
      for (const [setting, where] of changed) {
        const at = e.index === body.length ? 'the end of the body' : `RETURN at body line ${lineOf(body, e.index)}`;
        findings.push(`${key}: ${at} with ${setting} still as set at ${where}`);
      }
    }
  }
  return [...new Set(findings)];
}

const changesTenantContext = (body: string) =>
  setConfigCalls(body).some((c) => c.setting === null || TENANT_SETTINGS.includes(c.setting))
  || /\bSET\s+(?:LOCAL\s+|SESSION\s+)?breeze\.(?:scope|org_id|accessible_org_ids|accessible_partner_ids)\b/i.test(maskStrings(body));

function migrationDirs(): string[] {
  const extensions = readdirSync(join(REPO, 'ee'), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => `ee/${e.name}/migrations`);
  return ['apps/api/migrations', ...extensions];
}

function shippedDefinitions(): { files: number; defs: Map<string, FunctionDef> } {
  const defs = new Map<string, FunctionDef>();
  let files = 0;
  for (const dir of migrationDirs()) {
    let names: string[];
    try {
      names = readdirSync(join(REPO, dir)).filter((n) => n.endsWith('.sql')).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      files++;
      applyMigration(defs, `${dir}/${name}`, readFileSync(join(REPO, dir, name), 'utf8'));
    }
  }
  return { files, defs };
}

// Every shipped function or procedure that sets a tenant setting, as
// name/argument count. A new entry is reviewed for restoring the context.
const TENANT_CONTEXT_SETTERS: string[] = [
  'breeze_access_review_has_other_decider/3',
  'breeze_backup_feature_settings_parity_is_valid/1',
  'breeze_backup_reservation_not_tombstoned/0',
  'breeze_backup_reservation_tombstone_on_delete/0',
  'breeze_backup_seed_series_device_moved/0',
  'breeze_backup_snapshot_file_index_tenancy_reset/0',
  'breeze_backup_tree_checkpoints_device_moved/0',
  'breeze_bump_organization_user_permissions_epoch/0',
  'breeze_bump_partner_user_permissions_epoch/0',
  'breeze_bump_role_definition_users_epoch/0',
  'breeze_bump_role_permission_users_epoch/0',
  'breeze_check_config_policy_assignment_owner_row/0',
  'breeze_check_device_group_admission_owner/0',
  'breeze_check_device_group_membership_owner/0',
  'breeze_command_requester_authority/2',
  'breeze_command_requester_is_active/2',
  'breeze_command_requester_memberships/2',
  'breeze_config_policy_feature_reference_is_valid/3',
  'breeze_custom_field_no_cross_axis_shadow/0',
  'breeze_detach_partner_group_memberships_on_reparent/0',
  'breeze_device_command_incarnation_is_current/1',
  'breeze_device_custom_field_project/0',
  'breeze_device_custom_field_value_coherent/0',
  'breeze_device_decommission_clears_admissions/0',
  'breeze_device_groups_parent_owner_kind/0',
  'breeze_device_is_pending_assignment/1',
  'breeze_device_ownership_epoch_advance/0',
  'breeze_device_ownership_epoch_init/0',
  'breeze_device_reattach_intents_derive_source_parked/0',
  'breeze_enforce_backup_settings_stmt/0',
  'breeze_enforce_config_policy_assignment_integrity/0',
  'breeze_enforce_config_policy_assignment_target/0',
  'breeze_enforce_config_policy_feature_reference_statements/0',
  'breeze_enforce_onedrive_library_statements/0',
  'breeze_enforce_onedrive_settings_statements/0',
  'breeze_fix_watches_device_moved/0',
  'breeze_helper_principal_tokens_device_moved/0',
  'breeze_learned_network_site_gated_check/0',
  'breeze_learned_networks_device_moved/0',
  'breeze_merged_lineage_org_ids/0',
  'breeze_network_isolation_device_moved/0',
  'breeze_org_partner_trust_state/1',
  'breeze_org_tenant_status/1',
  'breeze_pam_chain_epoch_guard/0',
  'breeze_pam_epoch_binding/3',
  'breeze_pam_epoch_transfer_enabled/0',
  'breeze_patch_broken_installs_device_moved/0',
  'breeze_policy_predicates_converge/4',
  'breeze_policy_predicates_set/2',
  'breeze_rehome_device_custom_field_values/2',
  'breeze_report_series_archive_children/0',
  'breeze_report_series_child_partner_guard/0',
  'breeze_report_series_org_partner_guard/0',
  'breeze_report_series_target_mode_reset/0',
  'breeze_report_series_target_partner_guard/0',
  'breeze_revalidate_backup_refs_stmt/0',
  'breeze_revalidate_config_policy_assignment_targets/0',
  'breeze_revalidate_config_policy_feature_reference_org_statements/0',
  'breeze_revalidate_config_policy_feature_reference_policy_statements/0',
  'breeze_revalidate_config_policy_feature_reference_target_statements/0',
  'breeze_revalidate_config_policy_feature_references/0',
  'breeze_revalidate_device_group_admissions/0',
  'breeze_revalidate_device_group_memberships/0',
  'breeze_revalidate_onedrive_parent_statements/0',
  'breeze_serialize_config_policy_assignment_owner_deletes/0',
  'breeze_serialize_config_policy_assignment_owner_updates/0',
  'breeze_site_network_required_check/0',
  'breeze_stamp_device_command_incarnation/0',
  'breeze_topology_presence_device_moved/0',
  'breeze_topology_presence_graph_published/0',
  'breeze_topology_presence_mark_dirty/2',
  'breeze_validate_config_policy_assignment_new_rows/1',
  'breeze_validate_config_policy_assignment_target/3',
  'diagnostic_access_grants_fence_org_change/0',
];

describe('tenant context setters', () => {
  const { files, defs } = shippedDefinitions();
  const setters = [...defs.values()].filter((d) => changesTenantContext(d.body));

  it('reads the migrations it names', () => {
    expect(files).toBeGreaterThan(100);
    expect(defs.has('breeze_has_org_access/1')).toBe(true);
    expect(defs.has('breeze_has_org_access/3')).toBe(true);
  });

  it('the functions that set a tenant setting are exactly the reviewed list', () => {
    expect(setters.map((d) => d.key).sort()).toEqual(TENANT_CONTEXT_SETTERS);
  });

  it('functions that change the tenant context restore it before returning', () => {
    expect(setters.flatMap((d) => bodyFindings(`${d.key} (${d.file})`, d.body))).toEqual([]);
  });

  it('the check flags a missing restore, a restore on one path only, a session-level set, and a restore that is not the saved caller value', () => {
    const fn = (name: string, body: string) =>
      `CREATE OR REPLACE FUNCTION public.${name}(p uuid) RETURNS boolean LANGUAGE plpgsql AS $fn$\n${body}\n$fn$;\n`;
    const source = [
      fn('ctl_restores', `DECLARE _prev text := current_setting('breeze.scope', true);
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  PERFORM 1;
  PERFORM set_config('breeze.scope', COALESCE(_prev, ''), true);
  RETURN true;
END`),
      fn('ctl_no_restore', `BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  RETURN true;
END`),
      fn('ctl_one_path', `DECLARE _prev text := current_setting('breeze.accessible_org_ids', true);
BEGIN
  PERFORM set_config('breeze.accessible_org_ids', '', true);
  IF p IS NULL THEN
    RETURN false;
  END IF;
  PERFORM set_config('breeze.accessible_org_ids', COALESCE(_prev, ''), true);
  RETURN true;
END`),
      fn('ctl_session', `DECLARE _prev text := current_setting('breeze.org_id', true);
BEGIN
  PERFORM set_config('breeze.org_id', '', false);
  PERFORM set_config('breeze.org_id', _prev, false);
  RETURN true;
END`),
      fn('ctl_other_value', `DECLARE _prev text := current_setting('breeze.scope', true); _other text := 'partner';
BEGIN
  PERFORM set_config('breeze.accessible_partner_ids', '', true);
  PERFORM set_config('breeze.accessible_partner_ids', _other, true);
  RETURN true;
END`),
      fn('ctl_dropped', `BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  RETURN true;
END`),
      fn('ctl_hint', `BEGIN
  RAISE NOTICE 'set it with set_config(''breeze.scope'', ''system'', false)';
  RETURN true;
END`),
      fn('ctl_saved_late', `DECLARE _late text;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  _late := current_setting('breeze.scope', true);
  PERFORM set_config('breeze.scope', COALESCE(_late, ''), true);
  RETURN true;
END`),
      fn('ctl_other_setting', `DECLARE _prev_orgs text := current_setting('breeze.accessible_org_ids', true);
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  PERFORM set_config('breeze.scope', COALESCE(_prev_orgs, ''), true);
  RETURN true;
END`),
      fn('ctl_dash_literal', `DECLARE v text;
BEGIN
  v := '--';
  PERFORM set_config('breeze.scope', 'system', true);
  RETURN true;
END`),
      fn('ctl_case', `BEGIN
  PERFORM set_config('Breeze.Scope', 'system', true);
  RETURN true;
END`),
      fn('ctl_block_comment', `BEGIN
  /* the caller's scope is not saved */
  PERFORM set_config('breeze.scope', 'system', true);
  RETURN true;
END`),
      fn('ctl_commented_call', `BEGIN
  /* set_config('breeze.scope', 'system', false) */
  RETURN true;
END`),
      'DROP FUNCTION IF EXISTS public.ctl_dropped(uuid);',
    ].join('\n');
    const local = new Map<string, FunctionDef>();
    applyMigration(local, 'controls.sql', source);
    expect([...local.keys()].sort()).toEqual([
      'ctl_block_comment/1', 'ctl_case/1', 'ctl_commented_call/1', 'ctl_dash_literal/1', 'ctl_hint/1', 'ctl_no_restore/1',
      'ctl_one_path/1', 'ctl_other_setting/1', 'ctl_other_value/1', 'ctl_restores/1', 'ctl_saved_late/1', 'ctl_session/1',
    ]);
    // A set_config quoted inside a string literal or a block comment is not a call.
    expect(changesTenantContext(local.get('ctl_hint/1')!.body)).toBe(false);
    expect(changesTenantContext(local.get('ctl_commented_call/1')!.body)).toBe(false);
    local.delete('ctl_hint/1');
    local.delete('ctl_commented_call/1');
    const findings = Object.fromEntries([...local.values()].map((d) => [d.key, bodyFindings(d.key, d.body)]));
    expect(findings).toEqual({
      'ctl_restores/1': [],
      'ctl_no_restore/1': [
        'ctl_no_restore/1: RETURN at body line 4 with breeze.scope still as set at body line 3',
        'ctl_no_restore/1: the end of the body with breeze.scope still as set at body line 3',
      ],
      'ctl_one_path/1': ['ctl_one_path/1: RETURN at body line 6 with breeze.accessible_org_ids still as set at body line 4'],
      'ctl_session/1': [
        "ctl_session/1: set_config('breeze.org_id', …, false) is not transaction-local (body line 4)",
        "ctl_session/1: set_config('breeze.org_id', …, false) is not transaction-local (body line 5)",
      ],
      'ctl_other_value/1': [
        'ctl_other_value/1: RETURN at body line 6 with breeze.accessible_partner_ids still as set at body line 5',
        'ctl_other_value/1: the end of the body with breeze.accessible_partner_ids still as set at body line 5',
      ],
      // Saved after the switch, so it holds 'system', not the caller's scope.
      'ctl_saved_late/1': [
        'ctl_saved_late/1: RETURN at body line 7 with breeze.scope still as set at body line 6',
        'ctl_saved_late/1: the end of the body with breeze.scope still as set at body line 6',
      ],
      // Saved from a different setting.
      'ctl_other_setting/1': [
        'ctl_other_setting/1: RETURN at body line 6 with breeze.scope still as set at body line 5',
        'ctl_other_setting/1: the end of the body with breeze.scope still as set at body line 5',
      ],
      // A '--' inside a string literal is not a comment.
      'ctl_dash_literal/1': [
        'ctl_dash_literal/1: RETURN at body line 6 with breeze.scope still as set at body line 5',
        'ctl_dash_literal/1: the end of the body with breeze.scope still as set at body line 5',
      ],
      // An apostrophe inside a block comment does not open a string literal.
      'ctl_block_comment/1': [
        'ctl_block_comment/1: RETURN at body line 5 with breeze.scope still as set at body line 4',
        'ctl_block_comment/1: the end of the body with breeze.scope still as set at body line 4',
      ],
      // Setting names are case-insensitive.
      'ctl_case/1': [
        'ctl_case/1: RETURN at body line 4 with breeze.scope still as set at body line 3',
        'ctl_case/1: the end of the body with breeze.scope still as set at body line 3',
      ],
    });
  });
});
