import { PORTAL_TICKET_COMMENT_MAX_CHARS } from '@breeze/shared';
import { z } from 'zod';
import { PORTAL_REPORT_TYPES } from '../../services/portal/reportsSelfService';
import { PORTAL_RATE_LIMIT_REDIS_KEYS } from '../../services/portal/rateLimit';
import type { PortalSessionMethod } from './browserSession';

// ============================================
// Types
// ============================================

export type PortalSession = {
  token: string;
  portalUserId: string;
  orgId: string;
  authEpoch: number;
  /**
   * The sign-in method that minted the session (W3, plan D6). Every mint site
   * writes it; absent means a pre-W3 session, which `parseStoredPortalSession`
   * reads as `'password'`, exactly like a Redis payload without the field.
   */
  method?: PortalSessionMethod;
  /**
   * The org's proven Entra tenant at mint (W4, plan D9). Set for, and only
   * for, an `entra` session; `parseStoredPortalSession` refuses an entra
   * session without it.
   */
  entraTenantId?: string;
  /**
   * The verified Workspace domain (`hd`, lowercase) the sign-in resolved the
   * org from (W7, plan D7). Set for, and only for, a `google` session;
   * `parseStoredPortalSession` refuses a google session without a valid one.
   */
  googleHostedDomain?: string;
  createdAt: Date;
  expiresAt: Date;
};

export type PortalAuthContext = {
  user: {
    id: string;
    orgId: string;
    orgName?: string | null;
    email: string;
    name: string | null;
    /**
     * The CONTACT this login belongs to (#3258 W03), or null when it has none
     * (Entra SSO provisioning and the Outlook add-in's "create contact" both
     * mint logins without one).
     *
     * REQUIRED, not optional. Portal ticket ownership is
     * `submitted_by = me OR requester_contact_id = my contact`, so a context
     * built without this field does not fail — it silently narrows every read
     * back to login-only ownership and the customer stops seeing the tickets
     * they emailed in. Making it required means `portalAuthMiddleware` is the
     * only thing that can produce a PortalAuthContext, and every test double
     * has to state which case it is modelling.
     */
    contactId: string | null;
    receiveNotifications: boolean;
    status: string;
  };
  token: string;
  authMethod: 'bearer' | 'cookie';
  /**
   * Owning partner resolved by portalAuthMiddleware after the active-org gate.
   * Self-managed portal routes may use it as currentPartnerId for SELECT-only
   * partner-wide RLS branches. It does not grant partner-axis write access.
   *
   * Optional for legacy/test contexts and auth-gate-exempt teardown paths.
   */
  partnerId?: string | null;
  /**
   * Org -> partner -> UTC timezone chain, resolved once by
   * `portalAuthMiddleware` (`services/portal/timezone.ts`). Read models must
   * never resolve this themselves — they consume `auth.timezone`.
   */
  timezone: string;
};

declare module 'hono' {
  interface ContextVariableMap {
    portalAuth: PortalAuthContext;
    portalAuthAuditIdentity?: {
      userId: string;
      orgId: string;
      email: string;
    };
  }
}

// ============================================
// Constants
// ============================================

export const SESSION_TTL_MS = 1000 * 60 * 60 * 24;
export const SESSION_TTL_SECONDS = Math.floor(SESSION_TTL_MS / 1000);
export const RESET_TTL_MS = 1000 * 60 * 60;
export const PORTAL_SESSION_CAP = 20000;
export const PORTAL_RESET_TOKEN_CAP = 20000;
export const STATE_SWEEP_INTERVAL_MS = 60 * 1000;
export const PORTAL_SESSION_COOKIE_NAME = 'breeze_portal_session';
export const PORTAL_SESSION_COOKIE_PATH = '/';
export const CSRF_HEADER_NAME = 'x-breeze-csrf';
export const PORTAL_CSRF_COOKIE_NAME = 'breeze_portal_csrf_token';
export const PORTAL_CSRF_COOKIE_PATH = '/';
export const RESET_TTL_SECONDS = Math.floor(RESET_TTL_MS / 1000);
export const INVITE_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
export const INVITE_TTL_SECONDS = Math.floor(INVITE_TTL_MS / 1000);
export const PORTAL_INVITE_TOKEN_CAP = 20000;
/** Self-registration mailbox-proof link (portal registration W6, plan D8): 30 minutes. */
export const SELF_REGISTER_TTL_MS = 1000 * 60 * 30;
export const SELF_REGISTER_TTL_SECONDS = Math.floor(SELF_REGISTER_TTL_MS / 1000);
export const PORTAL_SELF_REGISTER_TOKEN_CAP = 10_000;

// The state-backend switch and the rate limiter live in the services layer
// (services/portal/rateLimit.ts) so services can use them without importing
// route modules; re-exported here for the routes that always read them from
// schemas.
export {
  PORTAL_RATE_BUCKET_CAP,
  PORTAL_USE_REDIS,
  RATE_LIMIT_SWEEP_INTERVAL_MS,
} from '../../services/portal/rateLimit';

export const PORTAL_REDIS_KEYS = {
  session: (token: string) => `portal:session:${token}`,
  userSessions: (userId: string) => `portal:user-sessions:${userId}`,
  resetToken: (hash: string) => `portal:reset:${hash}`,
  inviteToken: (hash: string) => `portal:invite:${hash}`,
  /** Portal OIDC flow state (W4), keyed by sha256(state); TTL 600 s. */
  oidcState: (hash: string) => `portal:oidc:state:${hash}`,
  /** Entra tenant proof-run link (W4), keyed by sha256(run token); TTL 72 h. */
  entraProofRun: (hash: string) => `portal:entra:proof-run:${hash}`,
  /**
   * Self-registration link (W6), keyed by sha256(raw token); TTL 1800 s. The
   * value is sealed by the API (serverSealedGrant `portal-self-register`), so
   * it carries the `sealed:` segment a release before sealing never reads
   * (that release used `portal:self-register:<hash>` for a plain value).
   */
  selfRegisterToken: (hash: string) => `portal:self-register:sealed:${hash}`,
  rlAttempts: PORTAL_RATE_LIMIT_REDIS_KEYS.attempts,
  rlBlock: PORTAL_RATE_LIMIT_REDIS_KEYS.block,
};

export const LOGIN_RATE_LIMIT = {
  windowMs: 5 * 60 * 1000,
  maxAttempts: 10,
  blockMs: 15 * 60 * 1000
} as const;

export const FORGOT_PASSWORD_RATE_LIMIT = {
  windowMs: 15 * 60 * 1000,
  maxAttempts: 5,
  blockMs: 30 * 60 * 1000
} as const;

export const RESET_PASSWORD_RATE_LIMIT = {
  windowMs: 15 * 60 * 1000,
  maxAttempts: 10,
  blockMs: 30 * 60 * 1000
} as const;

// #4797: throttles POST /profile/password's current-password guesses. Unlike
// the anonymous login/reset limits above, this route is already
// session-authed, so the key is the portal user id alone (see profile.ts) —
// mirrors the 5-attempts/5-min bucket `requireCurrentPasswordStepUp` uses for
// the equivalent /auth/* surface (apps/api/src/routes/auth/helpers.ts).
export const PASSWORD_CHANGE_RATE_LIMIT = {
  windowMs: 5 * 60 * 1000,
  maxAttempts: 5,
  blockMs: 15 * 60 * 1000
} as const;

// Self-registration (portal registration W6, plan D4 / OD3). Every limit is
// applied before anything address-specific and answers the same 429 for
// every address. The email key is sha256(normalized address), never the
// address; the domain limit is the spec's "per-domain-per-day".
const HOUR_MS = 60 * 60 * 1000;
export const SELF_REGISTER_IP_RATE_LIMIT = {
  windowMs: 15 * 60 * 1000,
  maxAttempts: 5,
  blockMs: 30 * 60 * 1000
} as const;
export const SELF_REGISTER_EMAIL_RATE_LIMIT = {
  windowMs: 24 * HOUR_MS,
  maxAttempts: 3,
  blockMs: 24 * HOUR_MS
} as const;
export const SELF_REGISTER_DOMAIN_RATE_LIMIT = {
  windowMs: 24 * HOUR_MS,
  maxAttempts: 50,
  blockMs: 24 * HOUR_MS
} as const;
export const SELF_REGISTER_VERIFY_RATE_LIMIT = {
  windowMs: 15 * 60 * 1000,
  maxAttempts: 10,
  blockMs: 30 * 60 * 1000
} as const;

// ============================================
// Zod Schemas
// ============================================

export const brandingParamSchema = z.object({
  domain: z.string().min(1)
});

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  orgId: z.string().guid().optional()
});

export const forgotPasswordSchema = z.object({
  email: z.string().email(),
  orgId: z.string().guid().optional()
});

/**
 * Control characters, plus the Unicode format and bidi-override characters
 * (Cf), and line/paragraph separators: a self-registration name is shown to
 * MSP staff in the access-request queue, so it must render as typed.
 */
const NAME_FORBIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/**
 * POST /portal/auth/self-register (W6 D3). Strict: the body never names an
 * org (inv. 1, 2) — the org comes only from the address's verified domain.
 * `email` uses forgotPasswordSchema's validator, capped at 254 (RFC 5321).
 */
export const selfRegisterSchema = z.object({
  email: z.string().email().max(254),
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((v) => !NAME_FORBIDDEN_CHARS.test(v), { message: 'Name contains characters that are not allowed' }),
}).strict();

/** POST /portal/auth/self-register/verify (W6 D9). */
export const selfRegisterVerifySchema = z.object({
  token: z.string().min(1).max(512),
}).strict();

export const resetPasswordSchema = z.object({
  token: z.string().min(1),
  password: z.string().min(8)
});

export const acceptInviteSchema = z.object({
  token: z.string().min(1),
  password: z.string().min(8),
  name: z.string().min(1).max(255).optional()
});

export const listSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional()
});

export const supportUsageQuerySchema = z.object({
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
});

export const portalReportListSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20)
});

// reportsSelfService imports the portal state constants above. Deferring this
// schema's construction avoids eagerly reading its canonical type list while
// that module cycle is still being initialized.
export const portalReportGenerateSchema = z.lazy(() => z.object({
  type: z.enum(PORTAL_REPORT_TYPES)
}));

export const portalReportRunParamSchema = z.object({
  id: z.string().guid()
});

// Service deliverables W04 (spec §8).
export const portalDeliverableParamSchema = z.object({ deliverableId: z.string().guid() });
export const portalDocumentParamSchema = z.object({ id: z.string().guid() });
// Spec §8 publishes the last 24 occurrences; the cap lives in the read model
// too, so a crafted query string cannot widen the window.
export const portalOccurrenceListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(24).default(24)
});

export const ticketPrioritySchema = z.enum(['low', 'normal', 'high', 'urgent']);

// Phase 2 (ticket intake forms): subject/description become optional when a
// formId is supplied — createTicket composes them from the form (title
// template + rendered responses). Portal keeps its OWN schema (does not
// import the shared createTicketSchema) per the Phase 2 plan's global
// constraints. `priority` has NO schema default (#8883 W5, explicit-choice
// provenance): the portal form sends it only when the customer chose one, an
// absent priority lets an intake form's default or a routing rule apply, and
// createTicket still falls back to 'normal'.
export const createTicketSchema = z
  .object({
    subject: z.string().min(1).max(255).optional(),
    description: z.string().min(1).optional(),
    priority: ticketPrioritySchema.optional(),
    formId: z.string().guid().optional(),
    formResponses: z.record(z.string(), z.unknown()).optional()
  })
  .superRefine((v, ctx) => {
    if (!v.formId && (!v.subject || !v.subject.trim())) {
      ctx.addIssue({ code: 'custom', path: ['subject'], message: 'subject is required unless a formId is provided' });
    }
    if (!v.formId && (!v.description || !v.description.trim())) {
      ctx.addIssue({ code: 'custom', path: ['description'], message: 'description is required unless a formId is provided' });
    }
    if (v.formResponses && !v.formId) {
      ctx.addIssue({ code: 'custom', path: ['formResponses'], message: 'formResponses requires formId' });
    }
  });

export const ticketParamSchema = z.object({
  id: z.string().guid()
});

// W08 #3902 — portal attachment content route params.
export const portalAttachmentParamSchema = z.object({
  id: z.string().guid(),
  attachmentId: z.string().guid()
});

export const ticketCommentParamSchema = z.object({
  id: z.string().guid(),
  commentId: z.string().guid()
});

export const commentSchema = z.object({
  content: z.string().min(1).max(PORTAL_TICKET_COMMENT_MAX_CHARS)
});

export const assetParamSchema = z.object({
  id: z.string().guid()
});

export const checkoutSchema = z.object({
  expectedReturnAt: z.string().datetime().optional(),
  checkoutNotes: z.string().max(2000).optional(),
  condition: z.string().max(100).optional()
});

export const checkinSchema = z.object({
  checkinNotes: z.string().max(2000).optional(),
  condition: z.string().max(100).optional()
});

export const updateProfileSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  receiveNotifications: z.boolean().optional(),
  // Password changes require current-password proof and session revocation on
  // POST /profile/password. Keep the legacy field explicit so it is rejected
  // rather than silently stripped as an unknown compatibility property.
  password: z.never().optional()
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8)
});

// Network Visibility -- GET /network/assets query params (#5861, PR 2 review).
// assetType espelha os valores do discoveredAssetTypeEnum do pg; mantido como
// lista literal aqui (schemas.ts nao importa db/schema em nenhum outro lugar)
// para seguir o estilo auto-contido ja usado neste arquivo.
export const networkAssetsQuerySchema = z.object({
  siteId: z.string().guid().optional(),
  assetType: z.enum([
    'workstation',
    'server',
    'printer',
    'router',
    'switch',
    'firewall',
    'access_point',
    'phone',
    'iot',
    'camera',
    'nas',
    'unknown',
    'website',
    'service',
  ]).optional(),
  status: z.enum(['online', 'offline', 'unverified']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
