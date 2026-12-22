import { z } from 'zod';
import { EdrProviderRequestError, type EdrProviderAdapter } from '../types';
import { SOPHOS_HOST_ALLOWLIST } from './client';

//SKELETON
export const SOPHOS_MAX_CLOSURE_CONFIRMATIONS = 5;
const todo = (): never => { throw new EdrProviderRequestError('not implemented', { code: 'not_implemented', scope: 'connection', reauth: false }); };
export const sophosAdapter: EdrProviderAdapter = {
  key: 'sophos', label: 'Sophos Central', credentialsSchema: z.object({}), credentialFields: [], baseUrlPolicy: null,
  hostAllowlist: SOPHOS_HOST_ALLOWLIST,
  capabilities: {
    tenantModel: 'partner', perTenantHost: true, detectionDelivery: 'poll', detectionStatusModel: 'reread_open_on_inventory', actions: [],
    endpointIdentifiers: [], installer: 'none', requestBudget: {}, defaultIntervals: { detectionsMinutes: 15, inventoryMinutes: 60 },
    maxActionTargets: 1, firstSyncLookbackDays: 30, tenantFetchConcurrency: 2,
  },
  testConnection: async () => todo(), listTenants: async () => todo(), listEndpoints: async () => todo(), listDetections: async () => todo(),
  rereadDetectionStatus: async () => todo(),
};
