// Re-export from shared validators (canonical location per CLAUDE.md)
export {
  createConfigPolicySchema,
  copyConfigPolicySchema,
  updateConfigPolicySchema,
  addFeatureLinkSchema,
  updateFeatureLinkSchema,
  assignPolicySchema,
  applyAssignmentsSchema,
  diffSchema,
  targetQuerySchema,
  configPolicyIdParamSchema as idParamSchema,
  configPolicyLinkIdParamSchema as linkIdParamSchema,
  configPolicyAssignmentIdParamSchema as assignmentIdParamSchema,
  configPolicyDeviceIdParamSchema as deviceIdParamSchema,
} from '@breeze/shared/validators';

import { z } from 'zod';
import { listConfigPoliciesSchema as listConfigPoliciesBaseSchema } from '@breeze/shared/validators';
import { CONFIG_FEATURE_TYPES } from '../../services/configFeatureTypes';
import { listSortParams } from '../../utils/listSort';

// GET /configuration-policies: the filters of the shared schema, plus the order
// and the feature, which only this route reads.
export const listConfigPoliciesSchema = listConfigPoliciesBaseSchema.extend({
  ...listSortParams(['name', 'status', 'owner', 'updatedAt']),
  featureType: z.enum(CONFIG_FEATURE_TYPES).optional().describe(
    'Only policies that set this feature themselves. A policy that only inherits it from its parent is not in the result.',
  ),
});

// GET /configuration-policies/eligible-parents — which owner axis the caller is
// picking a parent for. `orgId` is required for the organization arm so the
// route can run its own canAccessOrg gate before the service filters by the
// ownership rule; the partner arm derives the partner from the token only.
export const eligibleParentsQuerySchema = z.discriminatedUnion('ownerScope', [
  z.object({ ownerScope: z.literal('organization'), orgId: z.string().guid() }),
  z.object({ ownerScope: z.literal('partner') }),
]);
