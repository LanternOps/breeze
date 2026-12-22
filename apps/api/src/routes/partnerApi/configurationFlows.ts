import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import { requirePartnerApiScope, type PartnerApiPrincipalContext } from '../../middleware/partnerApiAuth';
import { effectiveOrganizations, exportResource } from './configuration';
import type { ExportQueryInput } from './organizations';
import { flowExportEnvelopeSchema } from './schemas';

/**
 * W04b (#12444): the read-only flows export, GET /partner-api/flows.
 *
 * The same contract as the automations export: configuration:read, the coarse
 * per-org `flows` clock of partner_export_configuration_org_state, and
 * whole-record secret inspection. Partner-wide flows are emitted once per
 * accessible organization with sourceScope 'partner'.
 *
 * Every column read here must be in the UPDATE triggers' compare list
 * (migration 2027-02-28-160000), or an incremental read misses its change;
 * configurationFlows.test.ts pins the lists to each other. `live` is joined by
 * the flow's live publication pointer, which a paused flow keeps.
 */
function flowSource(principal: PartnerApiPrincipalContext, query: ExportQueryInput): SQL {
  return sql`
    WITH effective_orgs AS (${effectiveOrganizations(principal, query, 'flows')})
    SELECT f.id, eo.id AS org_id, f.created_at AT TIME ZONE 'UTC' AS created_at,
      eo.material_updated_at AS updated_at,
      jsonb_build_object(
        'sourceScope', CASE WHEN f.org_id IS NULL THEN 'partner' ELSE 'organization' END,
        'draft', jsonb_build_object(
          'name', f.name, 'description', f.description, 'definition', f.definition,
          'definitionVersion', f.definition_version, 'status', f.status
        ),
        'live', CASE WHEN live.id IS NULL THEN NULL ELSE jsonb_build_object(
          'sequence', live.publication_seq,
          'enabledAt', to_char(f.enabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'delegatorId', live.enabled_by_user_id,
          'definition', live.definition
        ) END
      ) AS definition
    FROM public.flows f
    JOIN effective_orgs eo ON f.org_id = eo.id
      OR (f.org_id IS NULL AND f.partner_id = ${principal.partnerId}::uuid)
    LEFT JOIN public.flow_versions live
      ON live.flow_id = f.id AND live.publication_seq = f.enabled_publication_seq
  `;
}

export const partnerConfigurationFlowRoutes = new Hono();

partnerConfigurationFlowRoutes.get('/flows', requirePartnerApiScope('configuration:read'), (c) =>
  exportResource(c, 'flows', flowExportEnvelopeSchema, flowSource));
