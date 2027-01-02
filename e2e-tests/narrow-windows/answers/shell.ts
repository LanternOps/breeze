import { LANGUAGE } from '../language';
import { COMPOUND, EARLIER, EMAIL, FOUR_WORDS, ID, URL_60, WORD } from '../names';
import type { Answers } from './types';

/** A token that the browser can read the scope from. It is signed by nobody. */
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const accessToken = `${part({ alg: 'none' })}.${part({ sub: ID.user, scope: 'partner', partnerId: ID.partner, orgId: null, exp: 4102444800 })}.none`;

/** A person of the partner with every permission. Their language is saved with them: without it the page forgets the one in the browser. */
export const user = {
  id: ID.user, email: EMAIL, name: FOUR_WORDS, status: 'active', partnerId: ID.partner, orgId: null, scope: 'partner',
  mfaEnabled: true, mfaMethod: 'totp', totpEnrolled: true, hasPassword: true, requiresSetup: false, isPlatformAdmin: false,
  canManagePartnerWide: true, permissions: [{ resource: '*', action: '*' }], preferences: { locale: LANGUAGE }, createdAt: EARLIER, lastLoginAt: EARLIER,
};

const partner = {
  id: ID.partner, name: COMPOUND, billingCompanyName: COMPOUND, billingWebsite: URL_60, invoiceNumberPrefix: 'INV', invoiceFooter: `${COMPOUND} ${EMAIL} ${URL_60}`, slug: 'northwind', type: 'msp', plan: 'pro', status: 'active', timezone: 'UTC', currencyCode: 'EUR',
  serviceManagementMode: 'native', billingEmail: EMAIL, createdAt: EARLIER,
  settings: {
    timezone: 'UTC', dateFormat: 'YYYY-MM-DD', timeFormat: '24h', language: 'en', website: URL_60,
    contact: { name: FOUR_WORDS, email: EMAIL, phone: '+49 30 0000000', website: URL_60 },
    address: { street1: COMPOUND, city: WORD, region: FOUR_WORDS, postalCode: '00000', country: 'DE' },
    security: { requireMfa: true },
  },
};

const parked = (id: string, own: Record<string, string | null>) => ({
  id, osType: 'windows', osVersion: 'Windows 11 Pro 24H2', primaryMacAddress: '00:00:5e:00:53:01', agentVersion: '0.135.0', status: 'online',
  parkedAt: EARLIER, lastSeenAt: EARLIER, ...own,
});

/** What the frame around every page asks for, and the lists that many pages share. */
export const shellAnswers: Answers = {
  'POST /auth/refresh': { tokens: { accessToken, expiresInSeconds: 3600 } },
  'GET /users/me': user,
  'GET /config': {
    features: {
      billing: true, support: true, aiOperatorTasks: false, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, toolSources: true,
      flows: true, preAssignmentEnrollment: true, callerVerification: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false, mcpOAuth: false,
    },
    cfAccessLogin: { enabled: false }, registration: { enabled: false }, softwarePackages: { uploadsEnabled: true }, previewFeatures: [],
  },
  'GET /config/preview-features': { partnerPreviews: [] },
  'GET /config/ml-feature-flags': { data: {} },
  'GET /partner/me': { id: ID.partner, name: COMPOUND, status: 'active' },
  'GET /partner/me/entitlements': { plan: 'pro', entitlements: [] },
  'GET /orgs/partners': { data: [partner] },
  'GET /orgs/partners/me': partner,
  'GET /orgs/organizations/:id/contact-responsibilities': {
    responsibilities: [{
      role: 'technical', level: 'organization',
      contacts: [{ contactId: ID.other, name: WORD, email: EMAIL, phone: '+49 30 0000000', mobile: null, title: COMPOUND, isPrimary: true }],
    }],
  },
  'GET /devices/:id/reinstall-candidates': { source: { deviceId: ID.device, parked: false, rebindSupported: true }, candidates: [], reviewPending: false, openIntent: null, evidenceNotice: '' },
  'GET /billing/reporting-totals': {
    data: {
      status: 'available', targetCurrencyCode: 'EUR', requestedDate: '2026-10-14', maxStalenessDays: 7, rateDate: '2026-10-13', total: '1234567.89', groups: [], unavailableCurrencyCodes: [],
    },
  },
  'GET /orgs/organizations/:id/effective-settings': { effective: {}, locked: [], partnerDefaults: [] },
  'GET /pre-assignment/devices': {
    access: { fullAdmin: true },
    devices: [
      parked(ID.device, { hostname: WORD, serialNumber: WORD, manufacturer: COMPOUND, model: FOUR_WORDS, deployKeyName: COMPOUND }),
      parked(ID.other, { hostname: 'harbour-07', serialNumber: null, manufacturer: null, model: null, deployKeyName: null }),
    ],
  },
  'GET /system/version': { version: '0.135.0', latest: '0.135.0' },
  'GET /extensions/registry': { extensions: [] },
  'GET /nav/counts': { alerts: 1284, tickets: 962 },
  'GET /notifications': {
    notifications: [
      { id: ID.other, type: 'alert', title: WORD, message: `${COMPOUND} ${EMAIL}`, read: false, createdAt: EARLIER, link: `/alerts/${ID.alert}` },
    ],
    unreadCount: 128, total: 128,
  },
  'POST /events/ws-ticket': { ticket: 'made-up', expiresInSeconds: 60 },
  'GET /filters': { data: [], total: 0 },
  'GET /devices/query/fields': { data: [] },
  'GET /devices/options': { data: [{ id: ID.device, hostname: WORD, displayName: COMPOUND, orgId: ID.org, siteId: ID.site, osType: 'windows', status: 'online' }, { id: ID.other, hostname: 'harbour-08', displayName: null, orgId: ID.org, siteId: ID.site, osType: 'windows', status: 'online' }], page: { total: 2, hasMore: false, nextCursor: null } },
};
