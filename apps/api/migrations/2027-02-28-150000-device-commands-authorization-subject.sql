-- Requester re-check at claim for queued user commands (#5137, wave W06 of
-- #5131). Two additions:
--
-- 1. device_commands.authorization_subject: whose authority a queued command
--    was issued under, and which permission it needs, re-checked when the
--    device claims the row. Written only by queueCommand, for a command a
--    person issued in their own session (services/commandAuthorizationSubject.ts):
--      {"v": 1, "kind": "user", "userId": <users.id>,
--       "permission": {"resource": ..., "action": ...},
--       "scope": "partner"}            -- only for a partner session
--    One id, a permission name and the session scope: never a token, a name or
--    an address.
--    NULL on every row from before this migration and on every other command
--    (API key, OAuth client, AI agent, automation, system): those keep the
--    claim checks they have.
--
--    device_commands is intentionally system-scoped (no org_id, no RLS), so no
--    policy, cascade or export-policy change applies. A nullable column with
--    no default: metadata-only, no table rewrite.
--
-- 2. breeze_command_requester_memberships(uuid[], uuid): the live memberships
--    of the requesters of one claim batch, in one call. The heartbeat claim
--    runs under the AGENT's context (organization scope, the device's org, no
--    partner axis), which cannot read a partner technician's `users`,
--    `partner_users` or `roles` rows. Same reason and same shape as
--    breeze_command_requester_is_active (2026-11-05-101500) and
--    breeze_command_requester_authority (2026-12-09-100000).
--
--    How it differs from breeze_command_requester_authority, and why it is a
--    new function rather than a change to that one:
--      - a set of users per call, so a claim costs one statement however many
--        commands and requesters it holds;
--      - EVERY membership that reaches the org, not the first by precedence.
--        A technician with a partner role and a narrower role in the org is
--        admitted on whichever one their session carries, so the claim must
--        see both;
--      - a partner's hidden Quick Support org is reached by a technician with
--        `selected` org access whatever their list says, as in every request
--        (computeAccessibleOrgIds, middleware/auth.ts);
--      - `permissions` includes what the role inherits (#9600), as every
--        request does. The walk applies the rules of walkLineages in
--        services/roleInheritance.ts: same scope at each hop, the parent a
--        global built-in role or owned by the child's own partner / org, at
--        most 8 ancestors (MAX_ROLE_INHERITANCE_DEPTH), cycle-safe. A hop that
--        breaks a rule ends the walk, so it never adds another tenant's grant.
--
--    CONTRACT. NULL unless the CALLER's own context has org access to
--    target_org_id (evaluated before elevation) and the org exists. Otherwise
--    an object keyed by user id, with an entry only for a user bound to the
--    org's tenant (users.partner_id = the org's partner) or a platform admin:
--      {"platformAdmin": bool,         -- and no membership in ANY tenant: the
--                                      -- only case where sign-in gives them a
--                                      -- system session
--       "memberships": [{scope, roleId, orgAccess, allowedOrgIds,
--                        allowedSiteIds, permissions: [{resource, action}]}]}
--    `memberships` holds the organization_users row in the target org and the
--    partner_users row in the org's partner, each only with a role.
--    `allowedOrgIds` is narrowed to the target org, so the user's other
--    customer orgs are never disclosed. User status is NOT reported: the
--    requester-active gate runs first.
--
--    SECURITY DEFINER, fixed search_path, in-body save/elevate/restore of
--    `breeze.scope` with exactly ONE RETURN immediately preceded by the
--    restore; the elevated region is a single SELECT keyed by the explicit
--    ids — no writes, no dynamic SQL. EXECUTE revoked from PUBLIC, granted
--    only to breeze_app.
--
-- Idempotent (ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE, repeatable
-- REVOKE/GRANT). Writes no rows, so no migration-level system-scope election
-- is needed. No inner BEGIN/COMMIT.

ALTER TABLE device_commands ADD COLUMN IF NOT EXISTS authorization_subject jsonb;

CREATE OR REPLACE FUNCTION public.breeze_command_requester_memberships(
  requester_user_ids uuid[],
  target_org_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
  _caller_has_access boolean;
  _result jsonb := NULL;
BEGIN
  -- Evaluated in the CALLER's scope, before elevating.
  _caller_has_access := requester_user_ids IS NOT NULL
    AND target_org_id IS NOT NULL
    AND COALESCE(public.breeze_has_org_access(target_org_id), false);

  PERFORM set_config('breeze.scope', 'system', true);

  IF _caller_has_access THEN
    SELECT COALESCE(
             jsonb_object_agg(
               u.id::text,
               jsonb_build_object(
                 'platformAdmin', COALESCE(u.is_platform_admin, false)
                   AND NOT EXISTS (SELECT 1 FROM public.partner_users any_pu
                                    WHERE any_pu.user_id = u.id AND any_pu.role_id IS NOT NULL)
                   AND NOT EXISTS (SELECT 1 FROM public.organization_users any_ou
                                    WHERE any_ou.user_id = u.id AND any_ou.role_id IS NOT NULL),
                 'memberships', COALESCE((
                   SELECT jsonb_agg(jsonb_build_object(
                            'scope', m.scope,
                            'roleId', m.role_id,
                            'orgAccess', m.org_access,
                            'allowedOrgIds', CASE
                                               WHEN m.org_access = 'selected' AND o.type = 'quick_support' THEN jsonb_build_array(o.id)
                                               WHEN m.org_ids IS NULL THEN NULL
                                               WHEN o.id = ANY (m.org_ids) THEN jsonb_build_array(o.id)
                                               ELSE '[]'::jsonb
                                             END,
                            'allowedSiteIds', to_jsonb(m.site_ids),
                            'permissions', COALESCE((
                              WITH RECURSIVE lineage AS (
                                SELECT r.id, r.scope, r.partner_id, r.org_id, r.parent_role_id,
                                       0 AS depth, ARRAY[r.id] AS path
                                  FROM public.roles r
                                 WHERE r.id = m.role_id
                                UNION ALL
                                SELECT parent.id, parent.scope, parent.partner_id, parent.org_id, parent.parent_role_id,
                                       child.depth + 1, child.path || parent.id
                                  FROM lineage child
                                  JOIN public.roles parent ON parent.id = child.parent_role_id
                                 WHERE child.depth < 8
                                   AND NOT (parent.id = ANY (child.path))
                                   AND parent.scope = child.scope
                                   AND (
                                     (parent.is_system AND parent.partner_id IS NULL AND parent.org_id IS NULL)
                                     OR (child.scope::text = 'partner' AND parent.partner_id = child.partner_id)
                                     OR (child.scope::text = 'organization' AND parent.org_id = child.org_id)
                                   )
                              )
                              SELECT jsonb_agg(DISTINCT jsonb_build_object('resource', p.resource, 'action', p.action))
                                FROM lineage l
                                JOIN public.role_permissions rp ON rp.role_id = l.id
                                JOIN public.permissions p ON p.id = rp.permission_id
                            ), '[]'::jsonb)
                          ))
                     FROM (
                       SELECT 'organization'::text AS scope,
                              ou.role_id,
                              NULL::text AS org_access,
                              NULL::uuid[] AS org_ids,
                              ou.site_ids
                         FROM public.organization_users ou
                        WHERE ou.user_id = u.id
                          AND ou.org_id = o.id
                          AND ou.role_id IS NOT NULL
                       UNION ALL
                       SELECT 'partner'::text,
                              pu.role_id,
                              pu.org_access::text,
                              pu.org_ids,
                              NULL::uuid[]
                         FROM public.partner_users pu
                        WHERE pu.user_id = u.id
                          AND pu.partner_id = o.partner_id
                          AND pu.role_id IS NOT NULL
                     ) m
                 ), '[]'::jsonb)
               )
             ) FILTER (WHERE u.id IS NOT NULL),
             '{}'::jsonb
           )
      INTO _result
      FROM public.organizations o
      LEFT JOIN public.users u
        ON u.id = ANY (requester_user_ids)
       AND (u.partner_id = o.partner_id OR u.is_platform_admin = true)
     WHERE o.id = target_org_id
     GROUP BY o.id;
  END IF;

  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);
  RETURN _result;
END;
$$;

COMMENT ON FUNCTION public.breeze_command_requester_memberships(uuid[], uuid) IS
  'Claim-time requester memberships for one claim batch: NULL unless the caller has org access to target_org_id; otherwise {user id: {platformAdmin, memberships[]}} for the given users that belong to that org''s partner or are platform admins (platformAdmin: and hold no membership anywhere). Each membership (organization_users in the org, partner_users in the org''s partner) carries scope, role, org and site allowlists (org list narrowed to the target org) and the permissions of the role and the roles it inherits from. Lets the org-scoped agent claim re-check who queued a command on its own connection without widening users/partner_users RLS.';

REVOKE ALL ON FUNCTION public.breeze_command_requester_memberships(uuid[], uuid) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT EXECUTE ON FUNCTION public.breeze_command_requester_memberships(uuid[], uuid) TO breeze_app;
  END IF;
END $$;
