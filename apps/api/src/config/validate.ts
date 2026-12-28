import { isIP } from 'net';
import { parseCimdAllowedHosts } from '../oauth/cimdHosts';
import { MAX_BOOTSTRAP_TOKEN_TTL_MINUTES, OEM_LANES, parsePreviewFeatures } from '@breeze/shared';
import { parseUnattendedPrincipals } from '../services/mcpUnattendedPrincipals';
import { parseSharedCallbackCutoff } from '../services/ssoCallbackAddress';
import { knownVendorPairs, VENDOR_CANARY_MAX_PARTNERS } from '../services/vendorCanary';
import { TICKET_IMPORT_LIMIT_ENV_VARS } from '../services/ticketImport/importLimits';
import { z } from 'zod';
import { validateM365CustomerGraphReadRuntimeConfigAtBoot } from '../services/m365ControlPlane/runtimeConfig';
import { validateM365CustomerGraphActionsRuntimeConfigAtBoot } from '../services/m365ControlPlane/writeActionRuntimeConfig';
import { validateM365CommunicationsRuntimeConfigAtBoot } from '../services/m365ControlPlane/commsRuntimeConfig';
import { getPortalEntraConfig } from './portalEntra';
import { getPortalGoogleConfig } from './portalGoogle';
import { refuseOnTrustedProxyCidrFault, warnOnTrustedProxyCidrMismatch } from './proxyTrustBootCheck';
import { parseEmailReplyTo } from '../services/emailReplyTo';
import {
  OFFICIAL_RELEASE_REPOSITORY,
  RELEASE_SOURCE_REPOSITORY_SHAPE,
  isValidReleaseSourceRepository,
} from '../services/releaseSource';
import { EVENT_SUBSCRIBER_IDS, isSubscriberId } from '../services/eventSubscriberIds';
import { parsePlayIntegrityServiceAccount } from '../services/attestation/playIntegrity';
import { parseTunnelOriginConfig } from './tunnelOrigin';
import {
  TUNNEL_REWRITE_MAX_BYTES_DEFAULT,
  TUNNEL_REWRITE_MAX_BYTES_MAX,
  TUNNEL_REWRITE_MAX_BYTES_MIN,
  TUNNEL_REWRITE_OVERSIZE_MODES,
} from './tunnelRewriteLimits';
import { isPrivateServiceRange, normalizeInternalApiHost } from '../services/requestTransport';
import {
  canonicalCfAccessTeamDomain,
  decodePartnerApiCursorSigningKey,
  isRecognizedSelfHostSignal,
  parseEventPermissionEpochMode,
  parseApproverAssuranceDefaultEnforceFrom,
  parseOAuthAuthEpochEnforceAfter,
  isRoutableSlot,
  isValidInstanceSlot,
  ROUTED_SLOT_MAX_LENGTH,
  splitApiSlots,
  trimSlotValue,
} from './env';

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * W06 (#7604): minimum MCP_LLM_API_KEY length. Mirrors MIN_GATEWAY_KEY_LENGTH
 * (services/aiModels/connections.ts — not imported: it pulls in the DB layer);
 * envOpenAiBootstrap.test.ts asserts the two stay equal.
 */
export const MCP_LLM_MIN_API_KEY_LENGTH = 8;

// ---------------------------------------------------------------------------
// Insecure default detection
// ---------------------------------------------------------------------------

const INSECURE_PATTERNS = [
  'changeme',
  'change-me',
  'change_me',
  'password',
  'your-secret',
  'your-super-secret',
  'generate-a-random',
  'change-in-production',
  'must-be-at-least',
  'another-secret',
];

/** Known placeholder values from .env.example that must never be used in production. */
const KNOWN_PLACEHOLDER_VALUES = new Set([
  'your-super-secret-jwt-key-change-in-production-must-be-at-least-32-chars',
  'generate-a-random-hex-string-for-production',
  'your-enrollment-secret-change-in-production',
  'another-secret-for-sessions-change-in-production',
  'generate-a-random-secret-for-production',
  'generate-a-random-token-for-production',
]);

function looksInsecure(value: string): boolean {
  const lower = value.toLowerCase().trim();
  if (KNOWN_PLACEHOLDER_VALUES.has(lower)) return true;
  return INSECURE_PATTERNS.some((pattern) => lower.includes(pattern));
}

function decodeEncryptionKey(value: string): Buffer | null {
  const trimmed = value.trim();

  if (/^[a-f0-9]{64}$/i.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) {
    return null;
  }

  const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  try {
    const decoded = Buffer.from(padded, 'base64');
    const canonical = decoded.toString('base64').replace(/=+$/u, '');
    const input = padded.replace(/=+$/u, '');
    if (canonical !== input) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function validateProductionEncryptionKey(key: string, value: string, ctx: z.RefinementCtx): Buffer | null {
  const decoded = decodeEncryptionKey(value);
  if (!decoded || decoded.length !== 32) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [key],
      message: `${key} must be exactly 32 random bytes encoded as 64 hex characters or base64/base64url in production.`,
    });
    return null;
  }

  if (appearsWeakEncryptionKeyMaterial(decoded)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [key],
      message: `${key} appears to contain low-entropy key material. Generate 32 random bytes (e.g. openssl rand -hex 32).`,
    });
    return null;
  }

  return decoded;
}

function appearsWeakEncryptionKeyMaterial(decoded: Buffer): boolean {
  const uniqueBytes = new Set(decoded).size;
  if (uniqueBytes < 16) {
    return true;
  }

  if (decoded.length > 1) {
    const firstByte = decoded[0]!;
    const secondByte = decoded[1]!;
    const delta = (secondByte - firstByte + 256) % 256;
    let monotonic = true;
    for (let index = 1; index < decoded.length; index += 1) {
      if (decoded[index]! !== ((decoded[index - 1]! + delta) % 256)) {
        monotonic = false;
        break;
      }
    }
    if (monotonic) {
      return true;
    }
  }

  for (let blockSize = 1; blockSize <= decoded.length / 2; blockSize += 1) {
    if (decoded.length % blockSize !== 0) continue;
    let repeats = true;
    for (let index = blockSize; index < decoded.length; index += 1) {
      if (decoded[index] !== decoded[index % blockSize]) {
        repeats = false;
        break;
      }
    }
    if (repeats) {
      return true;
    }
  }

  return false;
}

function normalizedSecretValue(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function rejectSecretReuse(
  secrets: Array<{ key: string; value: string | undefined }>,
  ctx: z.RefinementCtx,
): void {
  const seen = new Map<string, string>();
  for (const { key, value } of secrets) {
    const normalized = normalizedSecretValue(value);
    if (!normalized) continue;

    const existingKey = seen.get(normalized);
    if (existingKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `${key} must not reuse secret material from ${existingKey}. Generate a dedicated random value for each key domain.`,
      });
      continue;
    }
    seen.set(normalized, key);
  }
}

function validateProductionPepper(
  key: 'ENROLLMENT_KEY_PEPPER' | 'MFA_RECOVERY_CODE_PEPPER',
  value: string | undefined,
  ctx: z.RefinementCtx,
): void {
  const pepper = value?.trim();
  if (!pepper) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [key],
      message: `${key} must be set in production. Generate a dedicated random secret (e.g. openssl rand -base64 32).`,
    });
    return;
  }

  if (looksInsecure(pepper)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [key],
      message:
        `${key} is set to an insecure default/placeholder value. Generate a strong random secret (e.g. openssl rand -base64 32).`,
    });
  }
  if (pepper.length < 32) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [key],
      message:
        `${key} must be at least 32 characters in production. Generate a strong random secret (e.g. openssl rand -base64 32).`,
    });
  }
}

function hasReleaseArtifactManifestPublicKey(data: {
  RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS?: string;
  BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS?: string;
}): boolean {
  return Boolean(
    data.RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS?.trim()
    || data.BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS?.trim()
  );
}

// The public trust anchor for OFFICIAL Breeze releases. Also embedded in the
// agent (agent/internal/updater/updater.go) and shipped uncommented in
// deploy/.env.example — which is exactly why it needs its own check below.
const OFFICIAL_RELEASE_MANIFEST_PUBLIC_KEY =
  'yzx8ftmcls6uBetFC5SYnZhBo+cbur3IX50TbBthTso=';

// True when every configured manifest key is the official one. A self-hoster
// pointing BINARY_GITHUB_REPOSITORY at their own signing repo while leaving the
// shipped official key in place would boot cleanly and then fail EVERY sync
// closed (their manifest cannot verify under the official key), freezing the
// fleet behind a single console.error. Catch it at boot instead.
function hasOnlyOfficialReleaseManifestPublicKey(data: {
  RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS?: string;
  BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS?: string;
}): boolean {
  const configured = [
    data.RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS,
    data.BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS,
  ]
    .flatMap((value) => (value ?? '').split(','))
    .map((key) => key.trim())
    .filter(Boolean);
  return (
    configured.length > 0
    && configured.every((key) => key === OFFICIAL_RELEASE_MANIFEST_PUBLIC_KEY)
  );
}

function isPrivateOrLocalProxyNetwork(ip: string): boolean {
  if (ip === '::1') return true;
  const lower = ip.toLowerCase();
  if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) return true;

  const octets = ip.split('.').map((part) => Number.parseInt(part, 10));
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part))) return false;
  const [first, second] = octets as [number, number, number, number];
  return (
    first === 10
    || first === 127
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
    || (first === 169 && second === 254)
    || (first === 100 && second >= 64 && second <= 127)
  );
}

/**
 * Task 26 (audit H-3) helper. Fires a Zod issue when a feature is "soft-enabled"
 * (its flag/URL is present) but a required companion secret is missing or
 * whitespace-only. Production-only enforcement; callers must gate on
 * `NODE_ENV === 'production'`.
 */
function requireIf(
  condition: boolean,
  name: string,
  value: string | undefined,
  hint: string,
  ctx: z.RefinementCtx,
): void {
  if (!condition) return;
  if (value && value.trim()) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: [name],
    message: `${name} is required in production when ${hint}. Without it the feature 5xxs at first use instead of failing at boot.`,
  });
}

/**
 * Wave 3 live-authorization rollout controls (`OAUTH_AUTH_EPOCH_ENFORCE_AFTER`,
 * `EVENT_PERMISSION_EPOCH_MODE`).
 *
 * The parsers themselves live in config/env.ts, but they are invoked HERE so a
 * misconfigured value refuses boot through the aggregated validator report
 * rather than throwing while env.ts is being imported. env.ts is imported by
 * this validator, by background jobs, by seeds and by scripts; a module-scope
 * throw there kills all of them and preempts every other config check.
 *
 * Shape is enforced in every environment — a value that is neither `compat`
 * nor `enforce`, or a timestamp without an explicit UTC/offset suffix, is a
 * bug regardless of NODE_ENV. Presence is enforced in production only, so
 * local dev keeps the documented defaults.
 */
function validateLiveAuthorizationRolloutConfig(
  data: {
    OAUTH_AUTH_EPOCH_ENFORCE_AFTER?: string;
    EVENT_PERMISSION_EPOCH_MODE?: string;
    MCP_OAUTH_ENABLED?: string;
  },
  isProduction: boolean,
  ctx: z.RefinementCtx,
): void {
  const truthy = (raw: string | undefined): boolean =>
    ['true', '1', 'yes', 'on'].includes((raw ?? '').trim().toLowerCase());

  const oauthDeadline = data.OAUTH_AUTH_EPOCH_ENFORCE_AFTER?.trim() ?? '';
  if (oauthDeadline) {
    try {
      // Non-strict options: this call only exercises the format check; the
      // presence rule is applied explicitly below so the message names the
      // production condition.
      parseOAuthAuthEpochEnforceAfter(oauthDeadline, { oauthEnabled: false, nodeEnv: undefined });
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OAUTH_AUTH_EPOCH_ENFORCE_AFTER'],
        message:
          'OAUTH_AUTH_EPOCH_ENFORCE_AFTER must be an absolute ISO timestamp with an explicit UTC/offset suffix (e.g. 2026-08-06T00:30:00Z). A local timestamp would move the OAuth compatibility deadline with the host timezone.',
      });
    }
  } else if (isProduction && truthy(data.MCP_OAUTH_ENABLED)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['OAUTH_AUTH_EPOCH_ENFORCE_AFTER'],
      message:
        'OAUTH_AUTH_EPOCH_ENFORCE_AFTER is required in production when MCP_OAUTH_ENABLED=true. It is the absolute end of the compatibility window for pre-Wave-3 access tokens that carry no auth_epoch claim; without it those tokens are accepted indefinitely. Choose one timestamp per rollout, at least ACCESS_TOKEN_TTL_SECONDS after the first new token-minting instance starts.',
    });
  }

  const eventMode = data.EVENT_PERMISSION_EPOCH_MODE?.trim() ?? '';
  if (eventMode) {
    try {
      parseEventPermissionEpochMode(eventMode, undefined);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['EVENT_PERMISSION_EPOCH_MODE'],
        message: 'EVENT_PERMISSION_EPOCH_MODE must be compat or enforce.',
      });
    }
  } else if (isProduction) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['EVENT_PERMISSION_EPOCH_MODE'],
      message:
        'EVENT_PERMISSION_EPOCH_MODE must be explicitly set in production to compat or enforce. Deploy new event-ticket writers with compat, then switch the whole fleet to enforce at least 60 seconds after the last version-one writer drains.',
    });
  }
}

/**
 * #9700: INTERNAL_SERVICE_CIDRS grants the FORCE_HTTPS exemption to socket
 * peers in range, so it must name a private network. A public or all-addresses
 * range would hand the exemption to internet clients. Enforced in every
 * environment: a bad value is a security bug wherever it runs.
 */
function validateInternalServiceExemption(
  cidrsRaw: string | undefined,
  hostsRaw: string | undefined,
  ctx: z.RefinementCtx,
): void {
  const cidrs = (cidrsRaw ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  for (const entry of cidrs) {
    if (!isPrivateServiceRange(entry)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['INTERNAL_SERVICE_CIDRS'],
        message:
          `INTERNAL_SERVICE_CIDRS entry ${entry} must be a valid IP or CIDR lying wholly inside a private network `
          + '(e.g. the compose bridge subnet, BREEZE_DOCKER_SUBNET). Public, over-wide and all-address ranges are refused.',
      });
    }
  }

  const hosts = (hostsRaw ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  for (const entry of hosts) {
    if (!normalizeInternalApiHost(entry)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['INTERNAL_API_HOSTS'],
        message: `INTERNAL_API_HOSTS entry ${entry} must be a bare host[:port], e.g. api:3001.`,
      });
    }
  }
}

function validateTrustedProxyCidrsForProduction(value: string | undefined, ctx: z.RefinementCtx): void {
  const entries = (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    // CRIT-1 / Task 25: boot-refuse instead of warn-and-default-to-loopback.
    //
    // Previous behavior was to fall back to loopback-only (127.0.0.1/32, ::1/128)
    // when TRUST_PROXY_HEADERS=true but TRUSTED_PROXY_CIDRS was empty. In a
    // real reverse-proxy deploy, the upstream proxy is never on loopback, so
    // isTrustedProxySource() rejects every request and getTrustedClientIp()
    // returns the proxy's own socket address for every connection. Per-IP
    // rate limits then collapse onto a single fingerprint and the login
    // rate-limit's secondary "UA + lang + XFF" fingerprint key — which the
    // attacker fully controls — becomes the only barrier. That is
    // exploitable for unlimited credential stuffing against any self-host
    // deployment one env-var typo away from this state.
    //
    // Hosted droplets already set TRUSTED_PROXY_CIDRS correctly; this change
    // closes the self-host footgun without affecting them. Operators who do
    // NOT run behind a proxy should set TRUST_PROXY_HEADERS=false instead.
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['TRUSTED_PROXY_CIDRS'],
      message:
        'TRUSTED_PROXY_CIDRS must be a non-empty CIDR list when TRUST_PROXY_HEADERS is enabled in production '
        + '(e.g. "172.30.0.11/32" for a local Caddy hop). Private-range proxies MUST be pinned to exact hosts '
        + '(/32 for IPv4, /128 for IPv6) — broad private CIDRs like 172.16.0.0/12 or 10.0.0.0/8 are rejected. '
        + 'Without it, every upstream proxy is rejected and per-IP rate limits collapse onto a spoofable fingerprint. '
        + 'If the API is NOT behind a reverse proxy, set TRUST_PROXY_HEADERS=false instead.',
    });
    return;
  }

  for (const entry of entries) {
    if (entry === 'private_ranges' || entry === '0.0.0.0/0' || entry === '::/0') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TRUSTED_PROXY_CIDRS'],
        message: 'TRUSTED_PROXY_CIDRS must not trust all private ranges or all source IPs.',
      });
      continue;
    }

    const [network, prefixRaw] = entry.split('/');
    if (!network || !isIP(network)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TRUSTED_PROXY_CIDRS'],
        message: `TRUSTED_PROXY_CIDRS contains an invalid IP/CIDR entry: ${entry}`,
      });
      continue;
    }

    if (!prefixRaw) continue;

    const version = isIP(network);
    const prefix = Number.parseInt(prefixRaw, 10);
    const maxPrefix = version === 4 ? 32 : 128;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TRUSTED_PROXY_CIDRS'],
        message: `TRUSTED_PROXY_CIDRS contains an invalid CIDR prefix: ${entry}`,
      });
      continue;
    }

    if (isPrivateOrLocalProxyNetwork(network) && prefix !== maxPrefix) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TRUSTED_PROXY_CIDRS'],
        message:
          'Private-network trusted proxies must be pinned to exact hosts (/32 for IPv4, /128 for IPv6), not broad private ranges.',
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Zod schema
// ---------------------------------------------------------------------------

const portSchema = z
  .string()
  .default('3001')
  .transform((val) => parseInt(val, 10))
  .pipe(z.number().int().min(1).max(65535));

// The plain-object half of the schema. Kept as its own binding purely so its
// key set can be enumerated — `validateConfig()` derives the object it validates
// from `ENV_SCHEMA_KEYS` below rather than from a hand-maintained pick list.
const envObjectSchema = z
  .object({
    // -- Required (always) ---------------------------------------------------
    DATABASE_URL: z
      .string({ error: 'DATABASE_URL is required' })
      .min(1, 'DATABASE_URL must not be empty')
      .refine((url) => url.startsWith('postgresql://') || url.startsWith('postgres://'), {
        message: 'DATABASE_URL must be a valid postgres:// or postgresql:// URL',
      }),

    DATABASE_URL_APP: z
      .string()
      .optional()
      .refine(
        (v) => !v || v.startsWith('postgres://') || v.startsWith('postgresql://'),
        { message: 'DATABASE_URL_APP must be a valid postgres:// or postgresql:// URL' },
      )
      .describe(
        'Explicit unprivileged request DB connection. If unset, Breeze derives the breeze_app URL using BREEZE_APP_DB_PASSWORD or POSTGRES_PASSWORD; production refuses direct DATABASE_URL fallback.',
      ),

    // -- TURN over TLS (#6163) ----------------------------------------------
    // Declared so collectWarnings() may read them; all three are optional and
    // unvalidated beyond being strings — the pairing warnings below do the work.
    TURN_HOST: z
      .string()
      .optional()
      .describe('Public IP of the TURN server. Without it the API advertises no TURN server at all.'),

    TURN_TLS_DIR: z
      .string()
      .optional()
      .describe('Host directory holding cert.pem + privkey.pem, mounted read-only into the bundled coturn at /etc/coturn/tls. Unset disables TURNS.'),

    TURN_TLS_HOST: z
      .string()
      .optional()
      .describe('Hostname ON the TURN TLS certificate. The API advertises a turns: URL only when this is set (TURN_HOST is a bare IP and would fail certificate validation).'),

    TURN_TLS_PORT: z
      .string()
      .optional()
      .describe('Port for the advertised turns: URL, and the TLS port the bundled coturn listens on. Defaults to 5349; use 443 for sites that allow only 80/443.'),

    BREEZE_APP_DB_PASSWORD: z
      .string()
      .optional()
      .describe('Password for the breeze_app role. If unset, ensureAppRole falls back to POSTGRES_PASSWORD.'),

    POSTGRES_PASSWORD: z
      .string()
      .optional()
      .describe('Standard Compose PostgreSQL password and fallback breeze_app derivation credential.'),

    // Issue #915: dedicated connection string for the `breeze_audit_admin`
    // login role used ONLY by the audit-log retention worker. When set,
    // retention deletes run on a separate pool with connection-level
    // privilege separation, so audit_logs DELETE is unreachable from the
    // main breeze_app pool. When unset, retention falls back to the legacy
    // shared-credential path and logs a startup warning. Optional so
    // existing deploys keep working until they provision the credential.
    AUDIT_ADMIN_DATABASE_URL: z
      .string()
      .optional()
      .refine(
        (v) => !v || v.startsWith('postgres://') || v.startsWith('postgresql://'),
        { message: 'AUDIT_ADMIN_DATABASE_URL must be a valid postgres:// or postgresql:// URL' },
      )
      .describe('Optional dedicated connection for the breeze_audit_admin role (audit retention worker, issue #915). If unset, retention uses the legacy breeze_app + SET ROLE path.'),

    // Optional. When set, the shared SSO callback address stops completing
    // sign-ins from this moment on, for providers that have not switched to
    // their own address (services/ssoCallbackAddress.ts). Unset = never.
    SSO_SHARED_CALLBACK_CUTOFF: z
      .string()
      .optional()
      .refine(
        (v) => !v || !v.trim() || parseSharedCallbackCutoff(v) !== null,
        {
          message:
            'SSO_SHARED_CALLBACK_CUTOFF must be an ISO 8601 date (YYYY-MM-DD, read as 00:00 UTC) or a date-time with a time zone',
        },
      ),

    JWT_SECRET: z
      .string({ error: 'JWT_SECRET is required' })
      .min(1, 'JWT_SECRET must not be empty'),

    // Optional: zero-downtime JWT signing key rotation via kid header.
    // JSON map of kid → secret (each ≥32 chars). When set, JWT_ACTIVE_KID
    // must select one of the kids to sign new tokens. JWT_SECRET is then
    // retained as a verify-only fallback for legacy (no-kid) tokens.
    JWT_SIGNING_KEYRING: z.string().optional(),
    JWT_ACTIVE_KID: z.string().optional(),

    // -- E2E testing mode (must NEVER be enabled in production) ----------------
    E2E_MODE: z.string().optional(),

    APP_ENCRYPTION_KEY: z
      .string({ error: 'APP_ENCRYPTION_KEY is required' })
      .min(1, 'APP_ENCRYPTION_KEY must not be empty'),

    // Active key id for AAD-bound `enc:v2`/`enc:v3` ciphertext
    // (services/secretCrypto.ts). Optional: a deployment without it seals to
    // non-AAD `enc:v1`, which is the shipped default. It becomes REQUIRED once
    // M365_GRAPH_ACTIONS_TOOLS_ENABLED is on — see the superRefine rule below.
    APP_ENCRYPTION_KEY_ID: z.string().optional(),

    MFA_ENCRYPTION_KEY: z
      .string({ error: 'MFA_ENCRYPTION_KEY is required' })
      .min(1, 'MFA_ENCRYPTION_KEY must not be empty'),

    PARTNER_API_CURSOR_SIGNING_KEY: z.string().optional(),

    // -- Production-required -------------------------------------------------
    CORS_ALLOWED_ORIGINS: z.string().optional(),
    FORCE_HTTPS: z.string().optional(),
    // Security remediation Wave 5, Task 8 (TRANSPORT-001): PUBLIC_API_URL is
    // the ONLY source for the canonical HTTPS redirect Location
    // (services/requestTransport.ts) — inbound Host is never trusted or
    // reflected. Shape is only checked when FORCE_HTTPS=true (see the
    // superRefine block below); PUBLIC_API_URL is used unvalidated in many
    // other places (installer links, agent enrollment, etc.) when
    // FORCE_HTTPS is off, so this must not retroactively boot-refuse existing
    // deployments that don't force HTTPS.
    PUBLIC_API_URL: z.string().optional(),
    // Network Proxy host mode (spec 2026-10-06 §2). Unset = path mode only.
    // Validated in the superRefine below (shape + registrable-domain separation).
    TUNNEL_ORIGIN_TEMPLATE: z.string().optional(),
    TUNNEL_FRAME_ANCESTOR: z.string().optional(),
    // Network Proxy rewrite size bound (routes/tunnelHttpRewriteBody.ts).
    // Checked in the boot warnings below; a bad value falls back, never fails boot.
    TUNNEL_REWRITE_MAX_BYTES: z
      .string()
      .optional()
      .describe('Largest decoded device HTML/CSS body the Network Proxy rewrites, in bytes. Default 2097152 (2 MiB), between 65536 and 33554432.'),
    TUNNEL_REWRITE_OVERSIZE: z
      .string()
      .optional()
      .describe('What happens to a larger body: passthrough (default; sent unrewritten) or refuse (502).'),
    // Read by the tunnel-origin validator to derive the frame ancestor and to
    // compare registrable domains; used unvalidated elsewhere.
    PUBLIC_APP_URL: z.string().optional(),
    DASHBOARD_URL: z.string().optional(),
    PUBLIC_PORTAL_URL: z.string().optional(),
    PUBLIC_WEB_URL: z.string().optional(),
    PUBLIC_URL: z.string().optional(),
    API_URL: z.string().optional(),
    WEBAUTHN_ORIGIN: z.string().optional(),
    TRUST_PROXY_HEADERS: z.string().optional(),
    // Whether CF-Connecting-IP is trusted for client-IP resolution
    // (services/clientIp.ts). Boolean-ish; unset/empty means off. Format is
    // guarded in the superRefine below so a typo can't silently read as "off"
    // and strip client-IP attribution from rate limits, audit logs and IP
    // allowlists. collectWarnings() additionally warns in production when proxy
    // trust is on and this is off (SR2-16).
    TRUST_CF_CONNECTING_IP: z.string().optional(),
    TRUSTED_PROXY_CIDRS: z.string().optional(),
    // #9700: socket-peer range of in-cluster callers (portal/web SSR) whose
    // plain-HTTP hop to INTERNAL_API_HOSTS is exempt from FORCE_HTTPS. Empty
    // disables the exemption. Validated in the superRefine below.
    INTERNAL_SERVICE_CIDRS: z.string().optional(),
    INTERNAL_API_HOSTS: z.string().optional(),
    AGENT_ENROLLMENT_SECRET: z.string().optional(),
    ENROLLMENT_KEY_PEPPER: z.string().optional(),
    // Read at issuance through positiveIntEnv (services/installerBootstrapToken.ts),
    // which falls back on anything that is not a positive integer and clamps
    // to 30 days. Declared so collectWarnings() may report an over-maximum
    // value once at boot; deliberately not boot-refused.
    INSTALLER_BOOTSTRAP_TOKEN_TTL_MINUTES: z
      .string()
      .optional()
      .describe('Lifetime (minutes) of a newly issued installer bootstrap token when none is chosen. Default 10080 (7 days); values above 43200 (30 days) are clamped.'),
    // Ticket import byte bucket (#8313 W1): read per charge through
    // positiveIntEnv (services/migrationWindowLimits.ts), which falls back to
    // the default on anything but a plain positive integer. Declared so
    // collectWarnings() reports such a value once at boot; not boot-refused,
    // like the other knobs of its family.
    // Portal registration W8 (#11385, plan D7): read per run through
    // retentionEnforceFromEnv (services/portalDirectory/mode.ts), where any
    // value but true/1/false/0 runs report-only. Declared so collectWarnings()
    // reports such a value once at boot; never boot-refused (it fails safe).
    PORTAL_DIRECTORY_DEPROVISION_ENFORCE: z
      .string()
      .optional()
      .describe('Set to true to let directory deprovisioning disable customer-portal sign-ins; unset = report only.'),
    // Retention jobs that ENFORCE by default (retentionEnforceFromEnv with a
    // true code default): operational telemetry only. Declared so
    // collectWarnings() can tell the operator at boot what an unset flag does.
    AGENT_HEALTH_OBSERVATION_RETENTION_ENFORCE: z.string().optional(),
    SOFTWARE_INVENTORY_OBSERVATION_RETENTION_ENFORCE: z.string().optional(),
    FILESYSTEM_SNAPSHOT_RETENTION_ENFORCE: z.string().optional(),
    USER_NOTIFICATION_READ_RETENTION_ENFORCE: z.string().optional(),
    RESTART_BITLOCKER_EVENT_RECEIPT_RETENTION_ENFORCE: z.string().optional(),
    // Third-party install outcome retention (#14129, plan P11): read by
    // jobs/historyRetention/patchAndPosture.ts, which clamps the window to
    // 1..1095 and runs report-only unless the flag is true/1. Declared here
    // for the env contract only; never boot-refused (both fail safe).
    PATCH_INSTALL_OUTCOME_RETENTION_DAYS: z
      .string()
      .optional()
      .describe('Days to keep third-party install outcome rows and closed missing-app records: 1-1095, default 180.'),
    PATCH_INSTALL_OUTCOME_RETENTION_ENFORCE: z
      .string()
      .optional()
      .describe('Set to true to delete install outcome rows past PATCH_INSTALL_OUTCOME_RETENTION_DAYS; unset = report only.'),
    // Instance patch advisories (#14129, wave #14135): read by
    // jobs/patchAdvisoryAggregator; all fail safe, so never boot-refused.
    PATCH_ADVISORY_AGGREGATION_ENABLED: z
      .string()
      .optional()
      .describe('Kill switch for the patch advisory aggregator: unset, true, 1, yes or on = on; any other value turns it off.'),
    PATCH_ADVISORY_AUTO_ACTIVATE: z
      .string()
      .optional()
      .describe('Set to true or 1 to let the aggregator activate candidate advisories; unset = candidates only.'),
    PATCH_ADVISORY_THRESHOLDS: z
      .string()
      .optional()
      .describe('Optional JSON object overriding the advisory thresholds; invalid JSON falls back to defaults.'),
    // Signed patch advisory feed (#14129, wave #14137): read by jobs/patchAdvisoryFeedSync. Off
    // until both a URL and a key are set; a bad value only makes the sync reject, so never
    // boot-refused.
    PATCH_ADVISORY_FEED_ENABLED: z
      .string()
      .optional()
      .describe('Kill switch for the patch advisory feed sync: unset, true, 1, yes or on = on; any other value turns it off.'),
    PATCH_ADVISORY_FEED_URL: z
      .string()
      .optional()
      .describe('https URL of the directory holding the feed manifest.json; unset = no feed, no request.'),
    PATCH_ADVISORY_FEED_PUBLIC_KEYS: z
      .string()
      .optional()
      .describe("Comma-separated Ed25519 public keys of the feed's signer (never the release-signing keys); unset = no feed, no request."),
    // Feed publisher export (#14129, wave #14138): read by routes/internal/patchAdvisoryExport. A
    // missing or short token only keeps the route off (404), so never boot-refused.
    PATCH_ADVISORY_EXPORT_TOKEN: z
      .string()
      .optional()
      .describe('Bearer token for GET /internal/patch-advisories/export (the feed publisher); unset or shorter than 32 characters = the route answers 404.'),
    TICKET_IMPORT_MAX_BYTES_PER_HOUR: z
      .string()
      .optional()
      .describe('Attachment bytes one migration window may download and store per hour. A plain positive integer; default 2147483648 (2 GiB), never below 10485760 (one file).'),
    // Ticket import worker knobs (#8313 W4, services/ticketImport/importLimits.ts):
    // read per use through positiveIntEnv, which falls back to the default on
    // anything but a plain positive integer and clamps into range. Declared so
    // collectWarnings() reports an ignored value once at boot; not boot-refused.
    TICKET_IMPORT_WORKER_CONCURRENCY: z
      .string()
      .optional()
      .describe('Import slices one API process runs at once. Default 3, at most 32.'),
    TICKET_IMPORT_GLOBAL_CONCURRENCY: z
      .string()
      .optional()
      .describe('Import slices holding the lease across every process. Default 2; always kept below TICKET_IMPORT_WORKER_CONCURRENCY.'),
    TICKET_IMPORT_LEASE_MS: z
      .string()
      .optional()
      .describe('Lifetime of an import slice lease in ms, renewed every third of it. Default 60000, between 5000 and 600000.'),
    TICKET_IMPORT_SLICE_MS: z
      .string()
      .optional()
      .describe('Work one import slice does before it hands over, in ms. Default 300000, between 5000 and 3600000.'),
    TICKET_IMPORT_SOURCE_CONCURRENCY: z
      .string()
      .optional()
      .describe('Requests in flight to one import source at once. Default 2, at most 16.'),
    TICKET_IMPORT_SOURCE_TIMEOUT_MS: z
      .string()
      .optional()
      .describe('Timeout of one request to an import source, in ms. Default 30000, between 1000 and 300000.'),
    TICKET_IMPORT_MAX_CLOCK_SKEW_MS: z
      .string()
      .optional()
      .describe('How far in the future a source time may be and still be clamped to now, in ms. Default 300000.'),
    TICKET_IMPORT_MAX_ISSUES_PER_RUN: z
      .string()
      .optional()
      .describe('Report rows one import run keeps; counters stay exact beyond it. Default 50000.'),
    TICKET_IMPORT_MAX_TICKET_BYTES: z
      .string()
      .optional()
      .describe('Converted content of one imported ticket in bytes. Default 268435456 (256 MiB), between 1 MiB and 2 GiB.'),
    TICKET_IMPORT_MAX_TICKET_ARTICLES: z
      .string()
      .optional()
      .describe('Articles one imported ticket may have when read from the source. Default 10000, between 1 and 1000000.'),
    TICKET_IMPORT_MAX_TICKET_READ_BYTES: z
      .string()
      .optional()
      .describe('Article bytes one imported ticket may hold while it is read from the source. Default 268435456 (256 MiB), between 1 MiB and 2 GiB.'),
    MFA_RECOVERY_CODE_PEPPER: z.string().optional(),
    BREEZE_BOOTSTRAP_ADMIN_EMAIL: z.string().optional(),
    BREEZE_BOOTSTRAP_ADMIN_PASSWORD: z.string().optional(),
    BREEZE_BOOTSTRAP_ADMIN_NAME: z.string().optional(),
    BINARY_SOURCE: z.string().optional(),
    // "self-host" (default, today's behavior) | "hosted". A hosted deployment
    // must fail closed onto local binaries rather than ever falling back to
    // the public GitHub release — see the production validation block below
    // and services/binaryEdition.ts / services/binarySync.ts.
    BINARY_EDITION: z.string().optional(),
    // BYO signing (spec 3a): the release-source repository override consumed by
    // services/releaseSource.ts. Empty string means "unset" — both compose
    // files map it as `${BINARY_GITHUB_REPOSITORY:-}`, which always injects the
    // key. Shape is validated in EVERY environment so a typo'd override
    // boot-refuses instead of silently building garbage GitHub URLs.
    BINARY_GITHUB_REPOSITORY: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z
        .string()
        // Shared with the runtime resolver so boot validation and
        // getReleaseSourceRepository() can never drift apart.
        .refine(
          isValidReleaseSourceRepository,
          `BINARY_GITHUB_REPOSITORY must be ${RELEASE_SOURCE_REPOSITORY_SHAPE}`,
        )
        .optional(),
    ),
    GITHUB_REPO: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z
        .string()
        // Shared with the runtime resolver so boot validation and
        // getReleaseSourceRepository() can never drift apart.
        .refine(
          isValidReleaseSourceRepository,
          `GITHUB_REPO must be ${RELEASE_SOURCE_REPOSITORY_SHAPE}`,
        )
        .optional(),
    ),
    RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: z.string().optional(),
    BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: z.string().optional(),
    IS_HOSTED: z.string().optional(),
    AGENT_BACKUP_SERVER_URL: z.string().optional(),
    // API-side directory for local backup destinations (self-hosted only;
    // refused on a hosted deployment, see superRefine). '' = unset.
    BACKUP_LOCAL_ROOT: z.string().optional(),

    // Platform date from which partners without an explicit approval-security
    // enforcement choice require an approver device for high/critical
    // approvals. Read at runtime by approverAssuranceDefaultEnforceFrom() in
    // env.ts (blank = built-in date). Validated here so a typo fails boot
    // rather than silently keeping the built-in date.
    APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM: z
      .string()
      .optional()
      .refine(
        (v) => !v?.trim() || parseApproverAssuranceDefaultEnforceFrom(v) !== null,
        'APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM must be an ISO date (YYYY-MM-DD) or timestamp',
      ),

    // Per-source-IP limit on POST /api/v1/agents/enroll (#7472). Read at
    // runtime by getEnrollmentRateLimit() (blank = 10 per 60s). Validated here
    // so a typo fails boot instead of silently keeping the default.
    AGENT_ENROLL_RATE_LIMIT: z
      .string()
      .optional()
      .refine(
        (v) => !v?.trim() || /^[1-9]\d{0,8}$/.test(v.trim()),
        'AGENT_ENROLL_RATE_LIMIT must be a positive integer below 1,000,000,000',
      ),
    AGENT_ENROLL_RATE_WINDOW_SECONDS: z
      .string()
      .optional()
      .refine(
        (v) => !v?.trim() || (/^[1-9]\d{0,8}$/.test(v.trim()) && Number(v.trim()) <= 230),
        // The window is the /enroll 429 Retry-After; W09 agents cap Retry-After
        // at 300 s after x1.3 jitter (230 = AGENT_RETRY_AFTER_MAX_SECONDS, #9457).
        'AGENT_ENROLL_RATE_WINDOW_SECONDS must be a positive integer of at most 230',
      ),

    // Controlled agent-fleet rollout (decouple registration from promotion).
    // When false, binarySync registers new binaries WITHOUT touching
    // agent_versions.isLatest — the fleet upgrade target only changes via
    // POST /agent-versions/promote. Defaults TRUE (preserve current behavior:
    // sync = instant fleet upgrade target). Read at runtime by
    // getAgentAutoPromote(); validated here only for boolean format so a typo
    // is caught at boot instead of silently parsing to a surprising default.
    AGENT_AUTO_PROMOTE: z.string().optional(),

    // Automatic agent edition migration (#4072). Default false; read at
    // runtime by editionAutoMigrateEnabled() (services/agentEditionAutoMigrate.ts)
    // via envFlag(). Validated here for boolean format only, same class as
    // AGENT_AUTO_PROMOTE above — a typo must fail boot, not silently read as
    // "off" for an operator who believed they enabled auto-remediation.
    AGENT_EDITION_AUTO_MIGRATE_ENABLED: z.string().optional(),

    // Stateless MCP 2026-07-28 era kill switch (B-W03 #6157). Default false;
    // read per request by mcpStatelessEnabled() (services/mcpProtocol.ts).
    // Validated here for boolean format only, same class as
    // AGENT_AUTO_PROMOTE above.
    MCP_STATELESS_ENABLED: z.string().optional(),

    // Tier-3 over MCP via action intents (B-W04 #6158). Kill switch is boolean
    // (services/mcpIntentConfig.ts mcpTier3IntentsEnabled()); the knobs are read per call through
    // positiveIntEnv in config/env.ts. Validated here for format only.
    MCP_TIER3_INTENTS_ENABLED: z.string().optional(),
    MCP_INTENT_MAX_LIVE_PER_PRINCIPAL: z.string().optional(),
    MCP_INTENT_CREATES_PER_HOUR: z.string().optional(),
    MCP_INTENT_CREATES_PER_USER_PER_HOUR: z.string().optional(),
    MCP_APPROVAL_WAIT_MS: z.string().optional(),
    MCP_APPROVAL_WAITS_PER_PRINCIPAL: z.string().optional(),

    // MCP Apps pilot (B-W05 #6159). Boolean kill switch, read per call by
    // services/mcpAppsConfig.ts mcpAppsEnabled(). Validated here for format only.
    MCP_APPS_ENABLED: z.string().optional(),

    // MCP Tasks extension (B-W06 #6160). Boolean flag read per call by
    // services/mcpIntentConfig.ts mcpTasksEnabled() (effective only with
    // MCP_STATELESS_ENABLED); the three knobs are read per call there too.
    // Validated here for format only.
    MCP_TASKS_ENABLED: z.string().optional(),
    MCP_TASK_PENDING_POLL_INTERVAL_MS: z.string().optional(),
    MCP_TASK_POLL_INTERVAL_MS: z.string().optional(),
    MCP_TASK_TTL_GRACE_MS: z.string().optional(),

    // Signup-abuse detection kill switch / opt-in (services/abuseSignals).
    // Defaults to IS_HOSTED; read at runtime by abuseSignalsEnabled() in
    // env.ts. Validated here for boolean format only, for the same reason as
    // AGENT_AUTO_PROMOTE above — see the superRefine rule for why a typo here
    // is worse than a typo on most flags.
    ABUSE_SIGNALS_ENABLED: z.string().optional(),

    // Durable event dispatch (wave 3.5c, #4085). off = today's in-process
    // delivery only; shadow = mirror routing plans into receipts without
    // executing via the queue; enforce = the EVENT_DISPATCH_QUEUE_SUBSCRIBERS
    // cohort delivers via BullMQ only. Read at runtime by eventDispatchMode()
    // / eventDispatchQueueSubscribers() in env.ts. Validated here for
    // vocabulary/membership — see the superRefine rule below.
    EVENT_DISPATCH_MODE: z.string().optional(),
    EVENT_DISPATCH_QUEUE_SUBSCRIBERS: z.string().optional(),

    // Wave 5 Part B (#3827) sub-flag of BREEZE_AI_AGENTS_ENABLED. Gates
    // attemptPolicyDecision — read at runtime by policyDecideEnabled() in
    // env.ts. Validated here for boolean format only, same class as
    // AGENT_AUTO_PROMOTE above.
    BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED: z.string().optional(),

    // Recipe Library W06. Gates the identity_offboarding recipe, read at
    // runtime by aiOperatorIdentityOffboardingEnabled() in env.ts. Validated
    // here for boolean format only. Default off; nothing enables it.
    AI_OPERATOR_RECIPE_IDENTITY_OFFBOARDING_ENABLED: z.string().optional(),
    // R2: gates identity_onboarding, read by aiOperatorIdentityOnboardingEnabled().
    AI_OPERATOR_RECIPE_IDENTITY_ONBOARDING_ENABLED: z.string().optional(),

    // Task A7 (tool-catalog W1). Platform kill switch for tool sources, read
    // at runtime by toolSourcesEnabled() in env.ts. Validated here for
    // boolean format only, same class as AGENT_AUTO_PROMOTE above.
    TOOL_SOURCES_ENABLED: z.string().optional(),
    // billing#51: restrict a partner on a billing fraud flag. Read at runtime
    // by billingFraudFlagsEnabled() in env.ts; boolean format only here.
    PARTNER_TRUST_FRAUD_FLAGS_ENABLED: z.string().optional(),

    // Tool Catalog W3 (#5218). Platform kill switch for Flows, read at runtime
    // by flowsEnabled() in env.ts. Boolean-format validation only.
    FLOWS_ENABLED: z.string().optional(),
    // Unsupported preview of hidden features; never refuses boot (collectWarnings reports it).
    BREEZE_PREVIEW_FEATURES: z.string().optional(),
    LEARNED_NETWORKS_INGEST_ENABLED: z.string().optional(),
    // Tool catalog W04 (#5219): approval window of a parked Tier-3 flow step,
    // in hours (flowApprovalTtlHours() in env.ts). Integer 1..168 when set.
    FLOW_APPROVAL_TTL_HOURS: z.string().optional(),
    // Task A8: running flow runs per flow owner (flowMaxRunningPerOwner(),
    // integer 1..500) and the run-body retention window in days
    // (flowRunRetentionDays(), integer 7..3650).
    FLOW_MAX_RUNNING_PER_OWNER: z.string().optional(),
    FLOW_RUN_RETENTION_DAYS: z.string().optional(),
    // W05 (#5220): per-flow inbound webhook rate (flowWebhookRatePerMinute(),
    // 1..6000), non-accepted delivery retention days
    // (flowWebhookDeliveryRetentionDays(), 1..365) and the for-each parallel
    // ceiling (flowForEachMaxParallel(), 1..10).
    FLOW_WEBHOOK_RATE_PER_MINUTE: z.string().optional(),
    FLOW_WEBHOOK_DELIVERY_RETENTION_DAYS: z.string().optional(),
    FLOW_FOREACH_MAX_PARALLEL: z.string().optional(),

    // Task A7. Sub-flag allowing a tool source to target private/loopback
    // egress — an SSRF vector on the hosted platform, so it's refused there
    // outright in the superRefine below. Read at runtime by
    // toolSourcesAllowPrivateEgress() in env.ts.
    TOOL_SOURCES_ALLOW_PRIVATE_EGRESS: z.string().optional(),

    // AI execution plane (spec §8). Sub-flag of BREEZE_AI_AGENTS_ENABLED, read
    // at runtime by aiWorkspaceEnabled() in env.ts. Validated here for boolean
    // format only — the production coupling rule is in the superRefine below.
    BREEZE_AI_WORKSPACE_ENABLED: z.string().optional(),
    BREEZE_AI_ARTIFACT_CAPTURE_ENABLED: z.string().optional(),
    // Wisp (Wisp design §10). Hosted-only sub-flag of BREEZE_AI_AGENTS_ENABLED,
    // read at runtime by wispEnabled() in env.ts. Boolean format + the
    // production IS_HOSTED coupling are checked in the superRefines below.
    BREEZE_WISP_ENABLED: z.string().optional(),
    // Wisp evidence (#12956 W03a), read at runtime by wispEvidenceEnabled() in
    // env.ts, which also needs wispEnabled(). Boolean format checked below.
    BREEZE_WISP_EVIDENCE_ENABLED: z.string().optional(),
    // Wisp acting (#12956 W03b), read at runtime by wispAssessmentActEnabled()
    // and wispActOrgIds() in env.ts. Boolean / UUID-list format checked below.
    BREEZE_WISP_ASSESSMENT_ACT_ENABLED: z.string().optional(),
    BREEZE_WISP_ACT_ORG_IDS: z.string().optional(),
    BREEZE_AI_ACTION_REVIEW_SHADOW_PARTNER_IDS: z.string().refine(value => !value.trim() || value.split(',').every(id => z.string().uuid().safeParse(id.trim()).success), 'Expected comma-separated partner UUIDs').optional(),
    // Vendor updates (#11065): all dark by default. Read at runtime by
    // services/oemUpdates/flags.ts; checked in the superRefine below.
    BREEZE_OEM_UPDATES_ENABLED: z.string().optional(),
    // Browser remote desktop rollout flag (#9557), default off. Read at runtime
    // by browserDesktopEnabled() in env.ts; boolean format checked below.
    BREEZE_BROWSER_DESKTOP_ENABLED: z.string().optional(),
    BREEZE_OEM_UPDATES_PARTNER_ALLOWLIST: z.string().optional(),
    BREEZE_OEM_UPDATES_DISABLED_LANES: z.string().optional(),
    BREEZE_OEM_UPDATES_LAB_DEVICE_IDS: z.string().optional(),
    // Vendor canary (#11065 observe-first, services/vendorCanary.ts): who may run
    // best-guess vendor code, and a per feature:vendor kill switch. Unlike the lab
    // device list this IS allowed in production; that is its purpose.
    BREEZE_VENDOR_CANARY_PARTNER_IDS: z.string().optional(),
    BREEZE_VENDOR_CANARY_DISABLED: z.string().optional(),
    // 'vercel' | 'fake'. Resolved at runtime by resolveSandboxBackendName()
    // (services/workspace/sandboxBackend.ts), which refuses an unset value in
    // production; the superRefine below additionally refuses 'fake' there.
    AI_WORKSPACE_BACKEND: z.string().optional(),
    VERCEL_SANDBOX_TOKEN: z.string().optional(),
    VERCEL_TEAM_ID: z.string().optional(),
    VERCEL_PROJECT_ID: z.string().optional(),
    VERCEL_SANDBOX_REGION_EU: z.string().optional(),
    VERCEL_SANDBOX_REGION_US: z.string().optional(),
    // Margin/regional-rate multiplier on COMPUTE_PRICING (services/
    // aiComputePricing.ts). Default 1; a malformed value falls back to 1 there
    // rather than zeroing billing.
    AI_COMPUTE_PRICE_MULTIPLIER: z.string().optional(),

    // AI script authoring (W01b). Read at runtime by aiScriptAuthoringEnabled()
    // in env.ts. Validated here for boolean format only.
    BREEZE_AI_SCRIPT_AUTHORING_ENABLED: z.string().optional(),

    // Execution plane W01 (spec 2026-09-13 §8). Validated for SHAPE here so a
    // typo boot-refuses instead of silently reading as off / 'us'.
    BREEZE_REGION: z.string().optional(),
    ARTIFACT_BLOB_BACKEND: z.string().optional(),
    ARTIFACT_S3_ENDPOINT_EU: z.string().optional(),
    ARTIFACT_S3_ENDPOINT_US: z.string().optional(),
    ARTIFACT_S3_BUCKET_EU: z.string().optional(),
    ARTIFACT_S3_BUCKET_US: z.string().optional(),
    ARTIFACT_S3_REGION_EU: z.string().optional(),
    ARTIFACT_S3_REGION_US: z.string().optional(),
    ARTIFACT_S3_ACCESS_KEY: z.string().optional(),
    ARTIFACT_S3_SECRET_KEY: z.string().optional(),
    ARTIFACT_S3_SSE: z.string().optional(),

    // #1374 — L4 (critical-tier) platform-attestation gate. Defaults TRUE; read
    // at runtime by authenticatorAttestationEnforced() in env.ts. Validated here
    // for boolean format only, same class as AGENT_AUTO_PROMOTE above — and for
    // a sharper reason: this flag is a break-glass revert for a critical-tier
    // approval bypass, so a typo must fail boot rather than leave an operator
    // guessing which way it resolved.
    BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED: z.string().optional(),

    // Remote desktop start fence (default true). A recognized false value is
    // the explicit opt-out for fleets still on agents older than v0.114.0;
    // validated in the superRefine below so a typo refuses boot instead of
    // leaving an operator unsure which way it resolved.
    REMOTE_DESKTOP_FENCE_REQUIRED: z.string().optional(),

    // #1374 W04 — Google Cloud service account (JSON, or base64 of that JSON)
    // with the Play Integrity API enabled, used to decode Android
    // `decodeIntegrityToken` verdicts. OPTIONAL by design: Play Integrity only
    // ever stamps `app_integrity_verified_at`, never the trust basis, so an
    // unconfigured deploy degrades to Key-Attestation-only rather than refusing
    // Android approver-device registrations.
    //
    // Format IS validated, unlike most optional strings here: the failure mode
    // of a mangled paste (base64 truncated, `\n` un-escaped out of the PEM) is a
    // module that quietly reports "not configured" forever, so every Android
    // registration silently lands with a null app_integrity_verified_at and
    // nobody notices. A typo should stop the boot instead.
    PLAY_INTEGRITY_SERVICE_ACCOUNT: z
      .string()
      .optional()
      .refine((v) => v === undefined || parsePlayIntegrityServiceAccount(v) !== null, {
        message:
          'PLAY_INTEGRITY_SERVICE_ACCOUNT must be a Google service-account JSON (raw or base64) carrying client_email and private_key',
      })
      .describe(
        'Google service account (raw JSON or base64) used to decode Play Integrity verdicts on Android approver-device registration (#1374). Optional — absence degrades to Key-Attestation-only.',
      ),

    // Process role for the 3.5d socket/worker split (wave 3.5b, #4084). all
    // (default) = today's all-in-one process. Read at runtime by
    // breezeRole() in env.ts. Validated here for format only — absence means
    // 'all', and this is NOT required-in-production in this wave (that lands
    // with 3.5d once the split is actually exercised in prod topology).
    BREEZE_ROLE: z.string().optional(),

    // Stable name of this API process among several, and the V3 viewer-ticket
    // mint switch (#13656 W3a1). Read at runtime by breezeInstanceSlot() and
    // remoteTicketV3Enabled() in env.ts; checked in the superRefine below.
    BREEZE_INSTANCE_SLOT: z.string().optional(),
    BREEZE_REMOTE_TICKET_V3: z.string().optional(),
    // The slots the proxy routes (#13656 W3a2). Read by breezeApiSlots() in env.ts.
    BREEZE_API_SLOTS: z.string().optional(),
    // The slot that serves AI sessions (#13656 W4d). Read by breezeAiSlot() in env.ts.
    BREEZE_AI_SLOT: z.string().optional(),
    // The deployment secret of the operator drain routes (#14262,
    // routes/apiProcessDrain.ts). Unset: those routes are not there.
    BREEZE_API_DRAIN_TOKEN: z.string().optional(),

    // M365 Tier-3 write-action AI tools (the ten M365_HEADLESS_ACTIONS tools, e.g. m365_disable_user)
    // and the action-intents release worker's headless dispatch. Dark by
    // default. Read at runtime by writeActionRuntimeConfig.ts; declared here so
    // the format is guarded (a typo reads as OFF at the runtime flag parser,
    // silently disabling the tools an operator believed they had enabled) and so
    // the APP_ENCRYPTION_KEY_ID pairing rule below is schema-derived.
    M365_GRAPH_ACTIONS_TOOLS_ENABLED: z.string().optional(),

    // M365 tenant sync (wave 04). Dark by default; read at runtime by
    // isM365TenantSyncEnabled() in env.ts. Declared here so the format is
    // guarded — a typo reads as OFF at the runtime flag parser, silently
    // leaving the scheduler dark for an operator who believed they enabled it.
    M365_TENANT_SYNC_ENABLED: z.string().optional(),
    // Capacity dials for the sync worker/ticker. Format-guarded only: the
    // runtime accessors clamp, so a valid-but-silly value is an operator
    // choice, but a non-numeric value is a typo and must fail boot.
    M365_SYNC_CONCURRENCY: z.string().optional(),
    M365_SYNC_MAX_BACKLOG: z.string().optional(),
    M365_SYNC_TICK_BATCH: z.string().optional(),

    // MFA feature flag. When false, ALL requireMfa() gates become no-ops.
    // Warning is emitted in collectWarnings; we do NOT refuse boot (a
    // self-hosted operator may deliberately run 2FA-off).
    ENABLE_2FA: z.string().optional(),

    // SSO domain verification enforcement. When 'true', EVERY org is required to
    // verify its domain before SSO login is allowed. When unset or 'false', enforcement
    // is gradual: only orgs that already have a verified domain are gated.
    SSO_DOMAIN_VERIFICATION_STRICT: z.string().optional(),

    // OAuth Dynamic Client Registration (DCR) hardening. All default OFF.
    // See env.ts and provider.ts for the runtime read-paths; the
    // production-only validation in superRefine refuses boot when
    // OAUTH_DCR_ENABLED=true with neither OAUTH_DCR_REQUIRE_IAT=true nor
    // OAUTH_DCR_ALLOW_ANONYMOUS=true (no anti-spam posture chosen).
    OAUTH_DCR_ENABLED: z.string().optional(),
    OAUTH_DCR_REQUIRE_IAT: z.string().optional(),
    OAUTH_DCR_ALLOW_ANONYMOUS: z.string().optional(),
    // CIMD (B-W03 #6157): boolean flag + optional host allowlist, both checked
    // in the superRefine below.
    OAUTH_CIMD_ENABLED: z.string().optional(),
    OAUTH_CIMD_ALLOWED_HOSTS: z.string().optional(),

    // Wave 3 live-authorization rollout controls. Shape is validated in EVERY
    // environment (a garbage value is a bug anywhere); presence is required in
    // production only. Enforced here rather than at config/env.ts import time:
    // that module is imported by this validator and by every job/script, so a
    // module-scope throw there would preempt this aggregated report and break
    // unrelated processes that never touch OAuth or event sockets.
    OAUTH_AUTH_EPOCH_ENFORCE_AFTER: z.string().optional(),
    EVENT_PERMISSION_EPOCH_MODE: z.string().optional(),

    // -- Feature-flagged secrets (Task 26 / audit H-3) -----------------------
    // The validator only enforces these in production when the corresponding
    // soft-enable indicator (flag or "URL is set") is present. See the
    // matching superRefine block below for the exact pairing. None of these
    // are required at boot in development/test.
    //
    // MCP unattended Tier 3 opt-in (routes/mcpServer.ts). Comma-separated
    // `api_key:<id>` / `oauth_client_user:<client_id>/<user id>` entries;
    // collectWarnings() logs the configured principals and malformed entries.
    MCP_UNATTENDED_TIER3_PRINCIPALS: z.string().optional(),
    // OAuth (MCP) — required when MCP_OAUTH_ENABLED=true:
    MCP_OAUTH_ENABLED: z.string().optional(),
    OAUTH_JWKS_PRIVATE_JWK: z.string().optional(),
    OAUTH_COOKIE_SECRET: z.string().optional(),

    // Billing — required when corresponding URL is set (the URL is the
    // "soft-enable" indicator; without a key, the call silently 5xxs at first
    // request rather than at boot).
    BREEZE_BILLING_URL: z.string().optional(),
    BREEZE_BILLING_API_KEY: z.string().optional(),
    BILLING_SERVICE_URL: z.string().optional(),
    BILLING_SERVICE_API_KEY: z.string().optional(),

    // Stripe payments (billing) — feature dormant unless set. Per-partner API-key
    // model: partners paste their own key (no Connect OAuth), so STRIPE_CONNECT_CLIENT_ID
    // and STRIPE_OAUTH_REDIRECT_URL are gone. STRIPE_WEBHOOK_SECRET is retained for the
    // (legacy) inbound webhook signature check.
    STRIPE_SECRET_KEY: z.string().optional(),
    STRIPE_WEBHOOK_SECRET: z.string().optional(),

    // QuickBooks Online accounting connection foundation. These are optional
    // at boot because Phase A validates them lazily when a partner starts the
    // OAuth connect flow; missing values should not disable unrelated API use.
    QBO_CLIENT_ID: z.string().optional(),
    QBO_CLIENT_SECRET: z.string().optional(),
    QBO_REDIRECT_URI: z.string().optional(),
    QBO_ENVIRONMENT: z.string().optional(),
    // Optional at boot: only the webhook route needs it to verify inbound CDC
    // signatures, and a region without the Intuit webhook configured relies
    // on the 15-minute reconcile sweep instead.
    QBO_WEBHOOK_VERIFIER_TOKEN: z.string().optional(),

    // Xero accounting integration (W02). All optional at boot: the connect flow
    // validates the OAuth trio lazily (provider.configError()), the webhook key
    // is only read by POST /webhooks/xero (W05), and the daily limit defaults to
    // the Starter tier's 1000.
    XERO_CLIENT_ID: z.string().optional(),
    XERO_CLIENT_SECRET: z.string().optional(),
    XERO_REDIRECT_URI: z.string().optional(),
    XERO_WEBHOOK_KEY: z.string().optional(),
    XERO_DAILY_CALL_LIMIT: z.string().optional(),

    // Customer portal "Sign in with Microsoft" (portal registration W4). The
    // portal's own Entra app; off unless BOTH the id and the secret are set.
    // Parsed at call time by config/portalEntra.ts; validated at boot below so
    // a malformed callback base fails here, not on a portal request.
    PORTAL_ENTRA_CLIENT_ID: z.string().optional(),
    PORTAL_ENTRA_CLIENT_SECRET: z.string().optional(),
    PORTAL_ENTRA_CALLBACK_BASE_URL: z.string().optional(),

    // Customer portal "Sign in with Google" (portal registration W7). The
    // portal's own Google OAuth client; off unless BOTH the id and the secret
    // are set. Parsed at call time by config/portalGoogle.ts; validated at boot
    // below, like the Entra app.
    PORTAL_GOOGLE_CLIENT_ID: z.string().optional(),
    PORTAL_GOOGLE_CLIENT_SECRET: z.string().optional(),
    PORTAL_GOOGLE_CALLBACK_BASE_URL: z.string().optional(),

    // Customer-portal self-registration kill switch (portal registration W6,
    // plan D2). Unset/empty, true or 1 → on; false or 0 → off. Read at call
    // time by config/portalSelfRegistration.ts (same accepted values); any
    // other value fails boot here.
    PORTAL_SELF_REGISTRATION_ENABLED: z
      .string()
      .optional()
      .refine((v) => v === undefined || /^\s*(true|false|1|0)?\s*$/i.test(v), {
        message: 'PORTAL_SELF_REGISTRATION_ENABLED must be one of true, 1, false or 0',
      }),

    // S3 / object storage — required when S3_BUCKET is set.
    S3_BUCKET: z.string().optional(),
    S3_ACCESS_KEY: z.string().optional(),
    S3_SECRET_KEY: z.string().optional(),

    // Email — required when EMAIL_PROVIDER explicitly selects a backend.
    EMAIL_PROVIDER: z.string().optional(),
    RESEND_API_KEY: z.string().optional(),
    SMTP_HOST: z.string().optional(),
    MAILGUN_API_KEY: z.string().optional(),
    MAILGUN_DOMAIN: z.string().optional(),
    // #3363: read by the mail service through services/emailReplyTo.ts, which
    // ignores a malformed value. Declared so collectWarnings() reports such a
    // value once at boot; never boot-refused (a reply address is not worth
    // stopping password-reset mail over).
    EMAIL_REPLY_TO: z
      .string()
      .optional()
      .describe('Reply-To for platform emails whose sender sets none. One plain address; unset sends no Reply-To.'),

    // -- Partner sending domains (spec 2026-09-17) ---------------------------
    // ALL optional, and none is ever required by an upgrade. Declared as plain
    // strings (not z.enum): compose maps optional vars as ${VAR:-}, so an unset
    // variable arrives as "" and a bare enum would refuse boot on every
    // deployment that upgrades. Value checks live in the superRefine, where ""
    // and unset both mean "the feature is off".
    EMAIL_DOMAINS_PROVIDER: z.string().optional(),
    EMAIL_DOMAINS_STATIC_ALLOWED: z.string().optional(),
    EMAIL_DOMAINS_RESEND_API_KEY: z.string().optional(),
    EMAIL_DOMAINS_RESEND_SENDING_KEY: z.string().optional(),
    EMAIL_DOMAINS_REGION: z.string().optional(),
    EMAIL_DOMAINS_MAX_PER_PARTNER: z.string().optional(),
    EMAIL_DOMAINS_DAILY_SEND_CAP: z.string().optional(),
    EMAIL_DOMAINS_PARTNER_ALLOWLIST: z.string().optional(),
    EMAIL_DOMAINS_DENYLIST: z.string().optional(),
    EMAIL_DOMAINS_WEBHOOK_SECRET: z.string().optional(),
    // Automatic suspension thresholds (spec §9.3). Optional strings like every
    // other EMAIL_DOMAINS_* key, and deliberately with NO requireIf: hosted
    // falls back to 0.08 / 50 / 3, self-hosted falls back to "off". Parsing and
    // range-checking live in services/emailDomains/config.ts.
    EMAIL_DOMAINS_AUTOSUSPEND_BOUNCE_RATE: z.string().optional(),
    EMAIL_DOMAINS_AUTOSUSPEND_MIN_MESSAGES: z.string().optional(),
    EMAIL_DOMAINS_AUTOSUSPEND_COMPLAINTS: z.string().optional(),

    // Cloudflare mTLS — when CLOUDFLARE_API_TOKEN is set, zone id is required.
    CLOUDFLARE_API_TOKEN: z.string().optional(),
    CLOUDFLARE_ZONE_ID: z.string().optional(),

    // Delegant M365 helpdesk — DELEGANT_BASE_URL is the soft-enable indicator.
    // When set, the service token + principal signing material are required;
    // without them every M365 tool call mints an empty/invalid principal JWT
    // and 5xxs (auth_failed) at first use instead of failing at boot.
    DELEGANT_BASE_URL: z.string().optional(),
    DELEGANT_SERVICE_TOKEN: z.string().optional(),
    DELEGANT_PRINCIPAL_SIGNING_KEY: z.string().optional(),
    DELEGANT_PRINCIPAL_KID: z.string().optional(),
    // -- Cloudflare Access JWT trust (Discussion #702) -----------------------
    // Operator opt-in to short-circuiting /auth/login when a valid CF Access
    // JWT is presented. Off by default. When on, TEAM_DOMAIN + AUD are
    // required; TRUSTS_MFA controls whether the minted Breeze session is
    // marked as MFA-satisfied by the CF Access policy (an operator
    // assertion, not derivable from the JWT itself).
    CF_ACCESS_TRUST_ENABLED: z.string().optional(),
    CF_ACCESS_TEAM_DOMAIN: z.string().optional(),
    CF_ACCESS_AUD: z.string().optional(),
    CF_ACCESS_TRUSTS_MFA: z.string().optional(),
    AUTH_BROWSER_TERMINAL_PREPARATION_ENABLED: z.string().optional(),

    // -- Native APNs push (replaces the Expo push relay) ---------------------
    // All optional at boot: push is an optional feature. If ANY APNS_* is set,
    // the superRefine "all-or-none" block below requires the four credential
    // fields (key/kid/team/bundle); APNS_ENVIRONMENT stays optional and
    // defaults to 'production' at the sender. APNS_AUTH_KEY holds the raw .p8
    // PEM contents and may contain literal "\n" escapes (env files can't carry
    // real newlines); the sender normalizes them before importPKCS8.
    APNS_AUTH_KEY: z.string().optional(),
    APNS_KEY_ID: z.string().optional(),
    APNS_TEAM_ID: z.string().optional(),
    APNS_BUNDLE_ID: z.string().optional(),
    // Empty string means "unset", matching the trim() semantics the all-or-none
    // block uses. Compose maps this as `${APNS_ENVIRONMENT:-}`, which always
    // injects the key — as "" when the operator hasn't set it — and a bare
    // `.optional()` enum rejects "" and refuses to boot. The string fields above
    // tolerate "" natively; only the enum needs this.
    APNS_ENVIRONMENT: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.enum(['sandbox', 'production']).optional()
    ),

    // -- Optional with defaults -----------------------------------------------
    API_PORT: portSchema,
    REDIS_URL: z.string().default('redis://localhost:6379'),
    REDIS_HOST: z.string().optional(),
    REDIS_PORT: z.string().optional(),
    REDIS_PASSWORD_FILE: z.string().optional(),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PARTNER_HOOKS_URL: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.string().url().optional(),
    ),
    PARTNER_HOOKS_SECRET: z.string().min(16).optional(),
    // Empty string means "unset" — same reason as APNS_ENVIRONMENT above: both
    // compose files map this as `${IP_ALLOWLIST_ENFORCEMENT_MODE:-}`, so the key
    // is ALWAYS injected, as "" when the operator hasn't set it. This enum only
    // started being enforced in #2896 (before that the value never reached the
    // parser at all), so without the preprocess every stack that leaves the
    // variable unset would refuse to boot on upgrade.
    IP_ALLOWLIST_ENFORCEMENT_MODE: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.enum(['enforce', 'off']).default('enforce'),
    ),

    // Security remediation Wave 5, Task 6 — the agent certificate/device
    // binding compatibility mode (services/agentCertificateBinding.ts),
    // shared by agent REST auth and the command WebSocket. Defaults to `off`
    // (NOT `enforce`, unlike IP_ALLOWLIST_ENFORCEMENT_MODE above) so an
    // unconfigured production deploy keeps booting exactly as before this
    // feature landed; an explicit but INVALID value still boot-refuses below
    // rather than silently falling back. Deliberately absent from
    // .env.example — see envComposeParity.test.ts's guard, which would then
    // require Compose wiring this task does not scope.
    AGENT_MTLS_BINDING_MODE: z.enum(['off', 'audit', 'enforce']).default('off'),

    // Security remediation Wave 6, Task 9 — agent manifest-signing-key-ID
    // requirement (routes/agents/heartbeat.ts pushes
    // configUpdate.require_manifest_signing_key_id=true ONLY when this is
    // explicitly 'true'). Defaults to false so a rolling deploy or a server
    // rollback stays compatible with agents that predate exact-key-ID
    // verification (Wave 6 Task 6/7). Strict two-value enum (not a free
    // `.optional()` string) so a typo boot-refuses instead of silently
    // staying on the safe default — see docs/operations/agent-network-and-manifest-rollout.md.
    AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID: z.enum(['true', 'false']).default('false'),

    // #8616 heartbeat retain-state kill switch (routes/agents/
    // heartbeatSettingsDecision.ts). Default on: a beat that advertises
    // securityCapabilities.retainStateProtocolVersion 1 gets `retainState`
    // for features with no decision this beat. 'false' answers every agent
    // with the legacy payload, as an older API would. Strict enum so a typo
    // boot-refuses instead of silently staying on.
    HEARTBEAT_RETAIN_STATE_ENABLED: z.enum(['true', 'false']).default('true'),
    AGENT_ECH_ENABLED: z.enum(['true', 'false']).default('true'),
    // #8318 T1 — agent TPM EK attestation (routes/agents/heartbeatSettingsDecision.ts
    // tpmAttestationEnabled). Default OFF until reinstall reattach (wave T2)
    // needs it; pushed as configUpdate.tpm_attestation_enabled. Strict enum
    // so a typo boot-refuses.
    TPM_ATTESTATION_ENABLED: z.enum(['true', 'false']).default('false'),
    // #13240 W04 — Breeze Assist per-person credentials and Assist requests
    // (services/assistRollout.ts). Rollout tools, not settings: off by default,
    // canary for the listed partners, on for all. Blank reads as off (compose
    // passes ''); a typo boot-refuses instead of silently staying off.
    ASSIST_IDENTITY_ROLLOUT: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.enum(['off', 'canary', 'on']).default('off'),
    ),
    ASSIST_IDENTITY_PARTNER_IDS: z.string().refine(value => !value.trim() || value.split(',').every(id => z.string().uuid().safeParse(id.trim()).success), 'Expected comma-separated partner UUIDs').optional(),
    ASSIST_REQUESTS_ROLLOUT: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.enum(['off', 'canary', 'on']).default('off'),
    ),
    ASSIST_REQUESTS_PARTNER_IDS: z.string().refine(value => !value.trim() || value.split(',').every(id => z.string().uuid().safeParse(id.trim()).success), 'Expected comma-separated partner UUIDs').optional(),
    // #14621 — command reconcile rollout (services/commandReconcileRollout.ts).
    // Off by default. Blank reads as off (compose passes ''); a typo boot-refuses.
    COMMAND_RECONCILE: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.enum(['off', 'canary', 'on']).default('off'),
    ),
    COMMAND_RECONCILE_ORG_IDS: z.string().refine(value => !value.trim() || value.split(',').every(id => z.string().uuid().safeParse(id.trim()).success), 'Expected comma-separated organization UUIDs').optional(),
    NETWORK_ISOLATION_ENABLED: z.enum(['true', 'false']).default('false'),
    NETWORK_ISOLATION_ENABLED_PARTNER_IDS: z.string().refine(value => !value.trim() || value.split(',').every(id => z.string().uuid().safeParse(id.trim()).success), 'Expected comma-separated partner UUIDs').optional(),
    // Signed offline release token key (#10102): base64 of a 32-byte Ed25519 seed, used for nothing
    // else. Unset = no episode carries a token key. The message never echoes it.
    NETWORK_ISOLATION_TOKEN_SIGNING_KEY: z.string().refine(value => !value.trim() || (/^[A-Za-z0-9+/]{43}=$/.test(value.trim()) && Buffer.from(value.trim(), 'base64').length === 32), 'Expected base64 of a 32-byte Ed25519 seed').optional(),

    // Phase 2 of per-partner LLM BYOK (#3922), Task 3.1 — gates catalog-mode
    // routing (partner_ai_connections.catalog_entry_id). Off by default so a
    // rolling deploy or rollback never exposes catalog selection ahead of
    // the resolver/route wiring that consumes it (Tasks 3.2+). When false,
    // selection-write routes 404 and existing catalog configs resolve as
    // unavailable('catalog_disabled') — fail-loud, never a silent fallback
    // to direct Anthropic. Strict two-value enum so a typo boot-refuses
    // instead of silently staying on the safe default.
    LLM_PROVIDER_CATALOG_ENABLED: z.enum(['true', 'false']).default('false'),

    // Caller verification (anti-vishing, #6354 W01). Exact-string contract:
    // unset or 'true' enables (W05 default); '' and 'false' disable. No generic boolean superRefine —
    // '1'/'yes'/'on' are refused at boot rather than silently accepted.
    CALLER_VERIFICATION_ENABLED: z.enum(['true', 'false', '']).optional(),
    // Workstation tier (#6354 W05): dark by default; same exact-string contract.
    CALLER_VERIFICATION_WORKSTATION_ENABLED: z.enum(['true', 'false', '']).optional(),

    // Security remediation Wave 6, Task 9 (approved plan deviation D1) — the
    // managed-software destination gate (services/managedSoftwareDispatchPolicy.ts).
    //   compat (default): a private destination still requires agent
    //     capability >= 1 and fails closed — that is the security fix, on
    //     from the first deploy. An apparently-public destination stays
    //     permitted to a capability-0 device so deploy day does not fail
    //     every in-flight software push to a not-yet-upgraded fleet.
    //   enforce: every managed-software command requires capability >= 1,
    //     public destinations included — the end state once the fleet has
    //     upgraded.
    // The runtime reader (getManagedSoftwarePolicyMode()) treats any
    // unset/unrecognized value as compat, by design, so a misconfiguration
    // can never silently take software deployment down. This schema still
    // boot-refuses an explicit typo/garbage value rather than silently
    // accepting it — the exact #2896 class of gap this task closes for both
    // of its own variables.
    MANAGED_SOFTWARE_POLICY_MODE: z.enum(['compat', 'enforce']).default('compat'),

    // -- Email-to-ticket ingest (Phase 4) ------------------------------------
    // Both optional. If MAILGUN_INBOUND_SIGNING_KEY is unset, `verify()` returns
    // false and the webhook responds 401 (permanent — the provider does NOT retry).
    // TICKETS_INBOUND_DOMAIN gates the slug-address resolver.
    MAILGUN_INBOUND_SIGNING_KEY: z.string().optional(),
    TICKETS_INBOUND_DOMAIN: z.string().optional(),

    // -- Anthropic-compatible backend override (#1412) -----------------------
    // Self-hosted operators can point the AI Agent at any Anthropic
    // /v1/messages-dialect backend (local vLLM 0.23+, a LiteLLM gateway) while
    // keeping full tool-use + the aiGuardrails stack — the SDK already honors
    // ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN. Validated as http(s) and
    // fail-closed when IS_HOSTED=true (see superRefine) so a stray value can
    // never redirect the platform's AI traffic. ANTHROPIC_MODEL overrides the
    // default model id for raw vLLM (no LiteLLM alias).
    ANTHROPIC_BASE_URL: z.string().optional(),
    ANTHROPIC_MODEL: z.string().optional(),

    // -- Alternative LLM backend (openai-compatible, e.g. vLLM) ---------------
    // Off by default. Chat-only PoC; tool-calling is not supported on this path.
    // '' = unset (compose maps these as `${VAR:-}`, #7640).
    MCP_LLM_PROVIDER: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.enum(['anthropic', 'openai-compatible']).default('anthropic'),
    ),
    MCP_LLM_BASE_URL: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.string().url().optional(),
    ),
    MCP_LLM_API_KEY: z.string().optional(),
    MCP_LLM_MODEL: z.string().optional(),
    MCP_LLM_PRICE_INPUT_PER_M_USD: z.string().optional().transform((v) => (v ? parseFloat(v) : 0)).pipe(z.number().min(0)),
    MCP_LLM_PRICE_OUTPUT_PER_M_USD: z.string().optional().transform((v) => (v ? parseFloat(v) : 0)).pipe(z.number().min(0)),
  });

const envSchema = envObjectSchema
  // --- Cross-field refinements (insecure defaults for required secrets) -------
  .superRefine((data, ctx) => {
    const isProduction = data.NODE_ENV === 'production';

    validateInternalServiceExemption(data.INTERNAL_SERVICE_CIDRS, data.INTERNAL_API_HOSTS, ctx);

    if (
      isProduction
      && !data.DATABASE_URL_APP?.trim()
      && !data.BREEZE_APP_DB_PASSWORD?.trim()
      && !data.POSTGRES_PASSWORD?.trim()
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DATABASE_URL_APP'],
        message:
          'Production requires DATABASE_URL_APP, BREEZE_APP_DB_PASSWORD, or POSTGRES_PASSWORD to configure the unprivileged request database role.',
      });
    }

    // #2288 — instance-level backup control-plane URL pushed to agents.
    // Malformed value = refuse to boot; a silently-dropped backup URL would
    // defeat the whole failover story exactly when it's needed.
    const backupUrlRaw = (data.AGENT_BACKUP_SERVER_URL ?? '').trim();
    if (backupUrlRaw) {
      let parsed: URL | null = null;
      try {
        parsed = new URL(backupUrlRaw);
      } catch {
        parsed = null;
      }
      const isLoopback =
        parsed !== null &&
        ['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname);
      const ok =
        parsed !== null &&
        (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopback));
      if (!ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['AGENT_BACKUP_SERVER_URL'],
          message:
            'AGENT_BACKUP_SERVER_URL must be a valid https:// URL (http:// allowed only for localhost)',
        });
      }
    }

    // API-side local backup storage reads operator-provisioned directories on
    // the API and worker servers. A hosted deployment does not offer it, so a
    // value there is a configuration mistake and refuses to boot.
    const backupLocalRoot = (data.BACKUP_LOCAL_ROOT ?? '').trim();
    const hostedForLocalBackup = ['true', '1', 'yes', 'on'].includes((data.IS_HOSTED ?? '').trim().toLowerCase());
    if (backupLocalRoot && hostedForLocalBackup) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BACKUP_LOCAL_ROOT'],
        message:
          'BACKUP_LOCAL_ROOT is not supported on a hosted deployment (IS_HOSTED=true). '
          + 'API-side local backup storage is a self-hosted feature; unset BACKUP_LOCAL_ROOT.',
      });
    }

    // --- JWT signing keyring (zero-downtime rotation) ---
    // Validated in every environment: a malformed keyring would break auth
    // regardless of NODE_ENV, and a silent fallback to JWT_SECRET could mask
    // a misconfigured production deploy.
    if (data.JWT_SIGNING_KEYRING && data.JWT_SIGNING_KEYRING.trim()) {
      let parsed: unknown;
      let parseOk = false;
      try {
        parsed = JSON.parse(data.JWT_SIGNING_KEYRING);
        parseOk = true;
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_SIGNING_KEYRING'],
          message: 'JWT_SIGNING_KEYRING must be a JSON object of kid → secret.',
        });
      }

      if (parseOk) {
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['JWT_SIGNING_KEYRING'],
            message: 'JWT_SIGNING_KEYRING must be a JSON object of kid → secret.',
          });
        } else {
          const entries = Object.entries(parsed as Record<string, unknown>);
          if (entries.length === 0) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['JWT_SIGNING_KEYRING'],
              message: 'JWT_SIGNING_KEYRING is empty. Either unset it or provide at least one kid.',
            });
          }
          for (const [kid, secret] of entries) {
            if (typeof secret !== 'string' || secret.length < 32) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['JWT_SIGNING_KEYRING'],
                message: `JWT_SIGNING_KEYRING['${kid}'] must be a string of at least 32 characters.`,
              });
            }
          }
          if (!data.JWT_ACTIVE_KID && entries.length > 0) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['JWT_ACTIVE_KID'],
              message: 'JWT_ACTIVE_KID must be set when JWT_SIGNING_KEYRING is configured.',
            });
          }
          if (
            data.JWT_ACTIVE_KID
            && !(parsed as Record<string, unknown>)[data.JWT_ACTIVE_KID]
          ) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['JWT_ACTIVE_KID'],
              message: `JWT_ACTIVE_KID='${data.JWT_ACTIVE_KID}' is not present in JWT_SIGNING_KEYRING.`,
            });
          }
        }
      }
    } else if (data.JWT_ACTIVE_KID) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_ACTIVE_KID'],
        message: 'JWT_ACTIVE_KID is set but JWT_SIGNING_KEYRING is empty.',
      });
    }

    // ANTHROPIC_BASE_URL (#1412): when set it must be a well-formed http(s)
    // URL, and it is fail-closed — permitted ONLY when self-host is
    // affirmatively declared (IS_HOSTED explicitly false/0/no/off). Unset /
    // empty / garbage / truthy IS_HOSTED all refuse it, so a stray value (or an
    // unmapped IS_HOSTED — the #570 footgun) can never redirect platform AI
    // traffic to a third-party endpoint. Enforced in every environment so a
    // misconfig is caught at boot, not at first AI request.
    const anthropicBaseUrl = data.ANTHROPIC_BASE_URL?.trim();
    if (anthropicBaseUrl) {
      if (!isRecognizedSelfHostSignal(data.IS_HOSTED)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ANTHROPIC_BASE_URL'],
          message:
            'ANTHROPIC_BASE_URL is a self-hosted-only feature and is refused unless self-host is '
            + 'affirmatively declared. Set IS_HOSTED explicitly to false (or 0/no/off) to use it. '
            + 'On the hosted platform — or with IS_HOSTED unset/invalid — it is refused so a stray '
            + 'value cannot route platform AI traffic to a third-party endpoint.',
        });
      }
      let parsedUrl: URL | null = null;
      try {
        parsedUrl = new URL(anthropicBaseUrl);
      } catch {
        parsedUrl = null;
      }
      if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ANTHROPIC_BASE_URL'],
          message:
            'ANTHROPIC_BASE_URL must be a well-formed http(s) URL (e.g. http://localhost:8000 or '
            + 'https://litellm.internal/v1).',
        });
      }
    }

    // PUBLIC_API_URL canonical form (Wave 5, Task 8 — TRANSPORT-001): the
    // force-HTTPS redirect (services/requestTransport.ts) builds its
    // Location ONLY from PUBLIC_API_URL, never from inbound Host. That
    // guarantee is only as good as PUBLIC_API_URL itself, so when
    // FORCE_HTTPS=true it must be unambiguous: https, no embedded
    // credentials (userinfo would either leak into every redirect or get
    // silently dropped depending on the client), and no query/fragment
    // (those would duplicate or get clobbered on every redirect since only
    // the request's OWN path/query are carried over). Gated purely on
    // FORCE_HTTPS=true, not NODE_ENV/isProduction — PUBLIC_API_URL is used
    // unvalidated in many other places when FORCE_HTTPS is off, so this must
    // never retroactively boot-refuse an existing deployment that doesn't
    // force HTTPS.
    {
      const forceHttpsNormalized = (data.FORCE_HTTPS ?? '').trim().toLowerCase();
      const isForceHttpsEnabled = forceHttpsNormalized === 'true' || forceHttpsNormalized === '1';
      if (isForceHttpsEnabled) {
        const publicApiUrlRaw = data.PUBLIC_API_URL?.trim();
        if (!publicApiUrlRaw) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['PUBLIC_API_URL'],
            message:
              'PUBLIC_API_URL is required when FORCE_HTTPS=true — the canonical HTTPS redirect Location is built from it alone.',
          });
        } else {
          let parsedPublicApiUrl: URL | null = null;
          try {
            parsedPublicApiUrl = new URL(publicApiUrlRaw);
          } catch {
            parsedPublicApiUrl = null;
          }
          if (!parsedPublicApiUrl) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['PUBLIC_API_URL'],
              message: 'PUBLIC_API_URL must be a well-formed URL when FORCE_HTTPS=true.',
            });
          } else {
            if (parsedPublicApiUrl.protocol !== 'https:') {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['PUBLIC_API_URL'],
                message: 'PUBLIC_API_URL must use https:// when FORCE_HTTPS=true.',
              });
            }
            if (parsedPublicApiUrl.username || parsedPublicApiUrl.password) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['PUBLIC_API_URL'],
                message: 'PUBLIC_API_URL must not contain a username or password when FORCE_HTTPS=true.',
              });
            }
            if (parsedPublicApiUrl.search) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['PUBLIC_API_URL'],
                message: 'PUBLIC_API_URL must not contain a query string when FORCE_HTTPS=true.',
              });
            }
            if (parsedPublicApiUrl.hash) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['PUBLIC_API_URL'],
                message: 'PUBLIC_API_URL must not contain a fragment when FORCE_HTTPS=true.',
              });
            }
          }
        }
      }
    }

    // Network Proxy tunnel origin (spec 2026-10-06 §2): refuse boot on a
    // malformed template or one sharing a registrable domain with any app origin,
    // in every NODE_ENV — a same-site tunnel origin is a tenant-isolation bug.
    const tunnelOrigin = parseTunnelOriginConfig(data);
    if (!tunnelOrigin.ok) {
      for (const issue of tunnelOrigin.issues) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [issue.path], message: `${issue.path} ${issue.message}` });
      }
    }

    // MCP_LLM_PROVIDER openai-compatible: endpoint + model id required at boot
    // (enforced in all environments, not just production). W06 (#7604, D6):
    // boot turns these into one env-managed OpenAI-compatible connection PER
    // PARTNER (services/aiModels/envOpenAiBootstrap.ts), so the path is
    // self-host only — refused unless self-host is affirmatively declared
    // (same fail-closed rule as ANTHROPIC_BASE_URL above). The key is optional
    // (keyless local model servers); when set it must meet the gateway
    // scrubber's minimum (MIN_GATEWAY_KEY_LENGTH). Messages never echo it.
    if (data.MCP_LLM_PROVIDER === 'openai-compatible') {
      if (!isRecognizedSelfHostSignal(data.IS_HOSTED)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['MCP_LLM_PROVIDER'],
          message:
            'MCP_LLM_PROVIDER=openai-compatible is for self-hosted Breeze (set IS_HOSTED explicitly to false). '
            + 'On hosted — or with IS_HOSTED unset/invalid — it is refused: it would create a connection for every '
            + 'partner. Add an OpenAI-compatible connection under Partner Settings → AI Providers & Models instead.',
        });
      }
      if (!data.MCP_LLM_BASE_URL) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['MCP_LLM_BASE_URL'],
          message: 'MCP_LLM_BASE_URL is required when MCP_LLM_PROVIDER is openai-compatible.',
        });
      }
      if (!data.MCP_LLM_MODEL?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['MCP_LLM_MODEL'],
          message: 'MCP_LLM_MODEL is required when MCP_LLM_PROVIDER is openai-compatible.',
        });
      }
      const mcpLlmKey = data.MCP_LLM_API_KEY?.trim();
      if (mcpLlmKey && mcpLlmKey.length < MCP_LLM_MIN_API_KEY_LENGTH) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['MCP_LLM_API_KEY'],
          message: `MCP_LLM_API_KEY must be at least ${MCP_LLM_MIN_API_KEY_LENGTH} characters when set (leave it empty for a keyless endpoint).`,
        });
      }
    }

    // Wave 3 live-authorization rollout controls. Shape checked everywhere,
    // presence required in production. See the helper for why this cannot live
    // at config/env.ts import time.
    validateLiveAuthorizationRolloutConfig(data, isProduction, ctx);

    // --- Required secrets: reject insecure values in production only ---
    if (isProduction) {
      const cursorSigningKey = decodePartnerApiCursorSigningKey(data.PARTNER_API_CURSOR_SIGNING_KEY);
      if (!cursorSigningKey || cursorSigningKey.length < 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PARTNER_API_CURSOR_SIGNING_KEY'],
          message:
            'PARTNER_API_CURSOR_SIGNING_KEY must decode to at least 32 bytes of random key material from canonical base64 in production.',
        });
      }
      if (cursorSigningKey?.equals(Buffer.from(data.JWT_SECRET, 'utf8'))) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PARTNER_API_CURSOR_SIGNING_KEY'],
          message:
            'PARTNER_API_CURSOR_SIGNING_KEY must not reuse UTF-8 JWT_SECRET key material. Generate a dedicated random key.',
        });
      }

      // E2E_MODE must never be enabled in production
      if (data.E2E_MODE === '1' || data.E2E_MODE === 'true') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['E2E_MODE'],
          message:
            'E2E_MODE must not be enabled in production. It disables rate limiting and other security controls.',
        });
      }

      const requiredSecrets: Array<{ key: string; value: string }> = [
        { key: 'JWT_SECRET', value: data.JWT_SECRET },
        { key: 'APP_ENCRYPTION_KEY', value: data.APP_ENCRYPTION_KEY },
        { key: 'MFA_ENCRYPTION_KEY', value: data.MFA_ENCRYPTION_KEY },
      ];

      for (const { key, value } of requiredSecrets) {
        if (looksInsecure(value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is set to an insecure default/placeholder value. Generate a strong random secret (e.g. openssl rand -base64 64).`,
          });
        }
      }

      const appEncryptionKeyBytes = validateProductionEncryptionKey(
        'APP_ENCRYPTION_KEY',
        data.APP_ENCRYPTION_KEY,
        ctx,
      );
      const mfaEncryptionKeyBytes = validateProductionEncryptionKey(
        'MFA_ENCRYPTION_KEY',
        data.MFA_ENCRYPTION_KEY,
        ctx,
      );
      if (
        appEncryptionKeyBytes
        && mfaEncryptionKeyBytes
        && appEncryptionKeyBytes.equals(mfaEncryptionKeyBytes)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['MFA_ENCRYPTION_KEY'],
          message:
            'MFA_ENCRYPTION_KEY must not reuse APP_ENCRYPTION_KEY key material. Generate a dedicated random value for each key domain.',
        });
      }

      // JWT_SECRET must be at least 32 characters in production
      if (data.JWT_SECRET.length < 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_SECRET'],
          message:
            'JWT_SECRET must be at least 32 characters in production. Generate a strong random secret (e.g. openssl rand -base64 64).',
        });
      }

      const agentEnrollmentSecret = data.AGENT_ENROLLMENT_SECRET?.trim();
      if (!agentEnrollmentSecret) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['AGENT_ENROLLMENT_SECRET'],
          message:
            'AGENT_ENROLLMENT_SECRET must be set in production. Generate a strong random secret (e.g. openssl rand -base64 32).',
        });
      } else {
        if (looksInsecure(agentEnrollmentSecret)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['AGENT_ENROLLMENT_SECRET'],
            message:
              'AGENT_ENROLLMENT_SECRET is set to an insecure default/placeholder value. Generate a strong random secret (e.g. openssl rand -base64 32).',
          });
        }
        if (agentEnrollmentSecret.length < 32) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['AGENT_ENROLLMENT_SECRET'],
            message:
              'AGENT_ENROLLMENT_SECRET must be at least 32 characters in production when configured. Generate a strong random secret (e.g. openssl rand -base64 32).',
          });
        }
      }

      validateProductionPepper('ENROLLMENT_KEY_PEPPER', data.ENROLLMENT_KEY_PEPPER, ctx);
      validateProductionPepper('MFA_RECOVERY_CODE_PEPPER', data.MFA_RECOVERY_CODE_PEPPER, ctx);

      // Task 27 (audit HIGH-2): require the manifest trust root in
      // production for BOTH BINARY_SOURCE=github AND BINARY_SOURCE=local.
      // - github mode: installer fallback assets are downloaded from the
      //   GitHub release page; the manifest signature is the only thing
      //   tying the asset bytes back to a release we built.
      // - local mode: per-deployment manifests are signed by a key minted
      //   into manifest_signing_keys (see services/manifestSigning.ts), but
      //   agents only verify those signatures when a trust root has been
      //   published to them via RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS. With
      //   the env var unset, releaseArtifactManifest.ts has no keys to
      //   verify against and the verification path silently falls back to
      //   accepting unsigned manifests — defeating the whole agent-update
      //   trust chain.
      // The previous `binarySource === 'github'` gate was the bug: a
      // self-host operator who switched to BINARY_SOURCE=local without
      // also wiring RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS would boot clean
      // and trust unsigned update manifests.
      if (!hasReleaseArtifactManifestPublicKey(data)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS'],
          message:
            'RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS must be set in production for both BINARY_SOURCE=github (verifies installer fallback assets against the signed release manifest) and BINARY_SOURCE=local (anchors per-deployment update manifests; without a trust root, agents accept unsigned manifests).',
        });
      }

      // AI execution plane (spec §8, §2.2 D-I). Modelled on the manifest-key
      // rule above: a feature whose misconfiguration is SILENT at boot and
      // expensive at runtime gets a boot-time refusal, not a console.error.
      //
      // Three couplings, each a real failure mode:
      //  - IS_HOSTED: the sandbox vendor account and its bill are LanternOps';
      //    a self-hoster enabling this spends our money in our tenant.
      //  - backend must be 'vercel': 'fake' runs model-authored code IN the API
      //    process with the API process's filesystem and network — not a
      //    sandbox at all — and an unset value would have
      //    resolveSandboxBackendName() throw on the first analysis run instead
      //    of here.
      //  - all three Vercel credentials: readVercelCredentials() deliberately
      //    never falls back to the SDK's ambient-env discovery, so a
      //    half-configured deploy fails every run rather than quietly using
      //    whatever token the host carries.
      const workspaceFlag = (data.BREEZE_AI_WORKSPACE_ENABLED ?? '').trim().toLowerCase();
      if (workspaceFlag === 'true' || workspaceFlag === '1' || workspaceFlag === 'yes') {
        if ((data.IS_HOSTED ?? '').trim().toLowerCase() !== 'true') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['IS_HOSTED'],
            message:
              'BREEZE_AI_WORKSPACE_ENABLED=true requires IS_HOSTED=true — the AI execution plane runs on a third-party sandbox vendor under the LanternOps account and is hosted-only (execution-plane design §8).',
          });
        }
        const backend = (data.AI_WORKSPACE_BACKEND ?? '').trim().toLowerCase();
        if (backend !== 'vercel') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['AI_WORKSPACE_BACKEND'],
            message:
              'BREEZE_AI_WORKSPACE_ENABLED=true requires AI_WORKSPACE_BACKEND=vercel in production. "fake" executes model-authored code inside the API process with the API process\'s filesystem and network — it is a test double, not an isolation boundary.',
          });
        }
        for (const key of ['VERCEL_SANDBOX_TOKEN', 'VERCEL_TEAM_ID', 'VERCEL_PROJECT_ID'] as const) {
          if (!data[key]?.trim()) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [key],
              message:
                `${key} must be set when BREEZE_AI_WORKSPACE_ENABLED=true — the Vercel SDK's ambient-credential fallback is deliberately not used, so a missing value fails every analysis run instead of booting cleanly.`,
            });
          }
        }
      }
      // Wisp is hosted-only (Wisp design §10): wispEnabled() already reads
      // false off-hosted, so a self-hosted deploy setting the flag is a
      // misconfiguration that would silently do nothing — refuse it at boot.
      const wispFlag = (data.BREEZE_WISP_ENABLED ?? '').trim().toLowerCase();
      if (wispFlag === 'true' || wispFlag === '1' || wispFlag === 'yes' || wispFlag === 'on') {
        if ((data.IS_HOSTED ?? '').trim().toLowerCase() !== 'true') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['IS_HOSTED'],
            message: 'BREEZE_WISP_ENABLED=true requires IS_HOSTED=true — Wisp is hosted-only (Wisp design §10).',
          });
        }
        // A Wisp grant borrows a human's authority on a fresh step-up proof
        // (Wisp design §4.2). With ENABLE_2FA off no step-up can be minted and
        // the grant path degrades to "session only", so refuse it in production.
        // Same falsy rule as envFlag('ENABLE_2FA', true).
        const enable2fa = (data.ENABLE_2FA ?? '').trim().toLowerCase();
        if (enable2fa !== '' && !['1', 'true', 'yes', 'on'].includes(enable2fa)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['ENABLE_2FA'],
            message: 'BREEZE_WISP_ENABLED=true requires ENABLE_2FA to stay on — Wisp grants are created and refreshed on a step-up proof (Wisp design §4.2).',
          });
        }
      }

      // The multiplier is the only knob between vendor list price and what an
      // org is charged. computePriceMultiplier() falls back to 1 for anything
      // unparseable — the right instinct, since zeroing billing is worse — but
      // that fallback is silent, so a typo (`1.5x`, a stray comma) would run at
      // 1x forever and only surface as a margin discrepancy nobody traces back.
      // Refuse at boot instead. Unset is fine and means 1.
      const multiplierRaw = data.AI_COMPUTE_PRICE_MULTIPLIER?.trim();
      if (multiplierRaw) {
        const multiplier = Number(multiplierRaw);
        if (!Number.isFinite(multiplier) || multiplier <= 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['AI_COMPUTE_PRICE_MULTIPLIER'],
            message:
              `AI_COMPUTE_PRICE_MULTIPLIER must be a finite positive number when set (got "${multiplierRaw}"). Leave it unset for 1x — an unparseable value would silently price every run at 1x.`,
          });
        }
      }

      // BYO signing (spec 3a): pointing the deployment at a NON-official
      // release repository only makes sense with a manifest trust root that is
      // the OVERRIDING repository's release key — without one, github-mode
      // sync would either fail closed on every release or (if the blanket
      // production key rule above were ever relaxed) accept unverified
      // third-party binaries. Kept as its own rule with its own message even
      // though the blanket rule currently subsumes the "unset" case.
      const releaseRepositoryOverrideKey = data.BINARY_GITHUB_REPOSITORY
        ? 'BINARY_GITHUB_REPOSITORY'
        : 'GITHUB_REPO';
      const releaseRepositoryOverride = (
        data.BINARY_GITHUB_REPOSITORY ?? data.GITHUB_REPO
      )?.trim().toLowerCase();
      if (
        releaseRepositoryOverride &&
        releaseRepositoryOverride !== OFFICIAL_RELEASE_REPOSITORY &&
        !hasReleaseArtifactManifestPublicKey(data)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [releaseRepositoryOverrideKey],
          message:
            `${releaseRepositoryOverrideKey} overrides the release source; production requires RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS to be set to the overriding repository's release manifest public key (NOT the official Breeze key).`,
        });
      }

      // BYO signing edition follow-up: a "hosted" deployment must never serve
      // binaries pulled from the public GitHub release (that release now
      // carries the self-host edition, unsigned by default). In production
      // that only holds if binaries come exclusively from the local volume
      // (BINARY_SOURCE=local — binarySync.ts's GitHub fallbacks are disabled
      // for edition=hosted, but the primary BINARY_SOURCE=github sync path
      // is not, so this is the boot-time backstop) AND a manifest trust root
      // is configured, so whatever manifest IS found in the local volume can
      // be verified rather than trusted blindly.
      const binaryEdition = (data.BINARY_EDITION || 'self-host').trim().toLowerCase();
      if (binaryEdition === 'hosted') {
        const binarySourceForEdition = (data.BINARY_SOURCE || 'github').trim().toLowerCase();
        if (binarySourceForEdition !== 'local') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['BINARY_SOURCE'],
            message:
              'BINARY_EDITION=hosted requires BINARY_SOURCE=local in production — a hosted deployment must never serve binaries fetched from the public GitHub release.',
          });
        }
        if (!hasReleaseArtifactManifestPublicKey(data)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS'],
            message:
              'BINARY_EDITION=hosted requires RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS to be set in production, so any release manifest found in the local binaries volume can be verified before being trusted.',
          });
        }
      }

      // "NOT the official Breeze key" above has to be enforced, not just
      // stated. deploy/.env.example ships the official key as an ACTIVE line
      // directly above the BINARY_GITHUB_REPOSITORY hint, so leaving it in
      // place while repointing is the default mistake, not an exotic one — and
      // it fails closed silently at sync time rather than loudly at boot.
      if (
        releaseRepositoryOverride &&
        releaseRepositoryOverride !== OFFICIAL_RELEASE_REPOSITORY &&
        hasOnlyOfficialReleaseManifestPublicKey(data)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS'],
          message:
            `${releaseRepositoryOverrideKey} points at a non-official release repository, but RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS is still (only) the official Breeze key. Manifests from that repository are signed by YOUR release key and can never verify under the official one, so every sync would fail closed and the fleet would silently stay on its current version. Set it to your own manifest public key — the signing workflow's run summary prints it.`,
        });
      }

      rejectSecretReuse(
        [
          { key: 'JWT_SECRET', value: data.JWT_SECRET },
          { key: 'PARTNER_API_CURSOR_SIGNING_KEY', value: data.PARTNER_API_CURSOR_SIGNING_KEY },
          { key: 'APP_ENCRYPTION_KEY', value: data.APP_ENCRYPTION_KEY },
          { key: 'MFA_ENCRYPTION_KEY', value: data.MFA_ENCRYPTION_KEY },
          { key: 'ENROLLMENT_KEY_PEPPER', value: data.ENROLLMENT_KEY_PEPPER },
          { key: 'MFA_RECOVERY_CODE_PEPPER', value: data.MFA_RECOVERY_CODE_PEPPER },
        ],
        ctx,
      );

      const bootstrapAdminEmail = data.BREEZE_BOOTSTRAP_ADMIN_EMAIL?.trim();
      const bootstrapAdminPassword = data.BREEZE_BOOTSTRAP_ADMIN_PASSWORD;
      if (bootstrapAdminEmail || bootstrapAdminPassword) {
        if (!bootstrapAdminEmail) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['BREEZE_BOOTSTRAP_ADMIN_EMAIL'],
            message:
              'BREEZE_BOOTSTRAP_ADMIN_EMAIL must be set when BREEZE_BOOTSTRAP_ADMIN_PASSWORD is provided.',
          });
        } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(bootstrapAdminEmail)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['BREEZE_BOOTSTRAP_ADMIN_EMAIL'],
            message: 'BREEZE_BOOTSTRAP_ADMIN_EMAIL must be a valid email address.',
          });
        } else if (bootstrapAdminEmail.toLowerCase() === 'admin@breeze.local') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['BREEZE_BOOTSTRAP_ADMIN_EMAIL'],
            message:
              'BREEZE_BOOTSTRAP_ADMIN_EMAIL must not use the development default admin address in production.',
          });
        }

        if (!bootstrapAdminPassword) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['BREEZE_BOOTSTRAP_ADMIN_PASSWORD'],
            message:
              'BREEZE_BOOTSTRAP_ADMIN_PASSWORD must be set when BREEZE_BOOTSTRAP_ADMIN_EMAIL is provided.',
          });
        } else if (bootstrapAdminPassword === 'BreezeAdmin123!') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['BREEZE_BOOTSTRAP_ADMIN_PASSWORD'],
            message:
              'BREEZE_BOOTSTRAP_ADMIN_PASSWORD must not use the development default password in production.',
          });
        } else if (bootstrapAdminPassword.length < 16) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['BREEZE_BOOTSTRAP_ADMIN_PASSWORD'],
            message: 'BREEZE_BOOTSTRAP_ADMIN_PASSWORD must be at least 16 characters in production.',
          });
        } else if (looksInsecure(bootstrapAdminPassword)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['BREEZE_BOOTSTRAP_ADMIN_PASSWORD'],
            message:
              'BREEZE_BOOTSTRAP_ADMIN_PASSWORD is set to an insecure default/placeholder value. Generate a strong random password.',
          });
        }
      }

      if (!data.CORS_ALLOWED_ORIGINS || data.CORS_ALLOWED_ORIGINS.trim() === '*') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CORS_ALLOWED_ORIGINS'],
          message:
            'CORS_ALLOWED_ORIGINS must be set to specific origins in production (wildcard * is not allowed).',
        });
      }

      const trustProxyHeaders = (data.TRUST_PROXY_HEADERS ?? '').trim().toLowerCase();
      const validBoolValues = new Set(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off']);
      if (!validBoolValues.has(trustProxyHeaders)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TRUST_PROXY_HEADERS'],
          message:
            'TRUST_PROXY_HEADERS must be explicitly set in production to true/false (or 1/0, yes/no, on/off).',
        });
      } else if (['true', '1', 'yes', 'on'].includes(trustProxyHeaders)) {
        validateTrustedProxyCidrsForProduction(data.TRUSTED_PROXY_CIDRS, ctx);
      }

      // IS_HOSTED gates the email-verification → status='active' path in
      // register.ts. Unset/unmapped on a hosted droplet would silently
      // drop new partners straight to 'active', bypassing the verify gate
      // (issue #570). Self-hosted deploys must opt out explicitly.
      const isHostedRaw = (data.IS_HOSTED ?? '').trim().toLowerCase();
      if (!validBoolValues.has(isHostedRaw)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['IS_HOSTED'],
          message:
            'IS_HOSTED must be explicitly set in production to true/false (or 1/0, yes/no, on/off). Hosted SaaS deployments set true; self-hosted deployments set false.',
        });
      }

      // OAuth DCR (Dynamic Client Registration) hardening (Task 21).
      // When DCR is enabled in production it must declare an anti-spam posture,
      // EITHER require an initial-access-token (OAUTH_DCR_REQUIRE_IAT=true) OR
      // deliberately allow anonymous registration (OAUTH_DCR_ALLOW_ANONYMOUS=
      // true). Anonymous DCR is the ONLY registration path public MCP clients
      // (Claude Desktop / claude.ai) can use — the IAT gate blocks them — so a
      // public MCP server sets OAUTH_DCR_ALLOW_ANONYMOUS and relies on the
      // compensating controls on /oauth/reg (per-IP rate limit, forced public
      // clients, PKCE S256, software_id rejection, daily stale-client GC).
      // Boot-refuse only the "DCR=true but neither posture chosen" misconfig so
      // an accidental deploy can't open an ungated registration endpoint.
      const dcrEnabledRaw = (data.OAUTH_DCR_ENABLED ?? '').trim().toLowerCase();
      const dcrRequireIatRaw = (data.OAUTH_DCR_REQUIRE_IAT ?? '').trim().toLowerCase();
      const dcrAllowAnonRaw = (data.OAUTH_DCR_ALLOW_ANONYMOUS ?? '').trim().toLowerCase();
      const dcrEnabled = ['true', '1', 'yes', 'on'].includes(dcrEnabledRaw);
      const dcrRequireIat = ['true', '1', 'yes', 'on'].includes(dcrRequireIatRaw);
      const dcrAllowAnon = ['true', '1', 'yes', 'on'].includes(dcrAllowAnonRaw);
      if (dcrEnabled && !dcrRequireIat && !dcrAllowAnon) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['OAUTH_DCR_REQUIRE_IAT'],
          message:
            'When OAUTH_DCR_ENABLED=true in production you must set EITHER OAUTH_DCR_REQUIRE_IAT=true (gate registration behind an initial-access-token) OR OAUTH_DCR_ALLOW_ANONYMOUS=true (deliberately permit anonymous DCR — required for public MCP clients like Claude, which cannot supply an IAT). Setting neither leaves POST /oauth/reg ungated by accident.',
        });
      }

      // --- Task 26 / audit H-3: feature-flagged secrets -------------------
      // Each soft-enabled feature must have its companion secret(s) present
      // at boot. Without this, the API boots clean and 5xxs only on the
      // first request that exercises the feature — which on a fresh prod
      // deploy can be hours after Caddy's healthcheck passes.
      //
      // Indicator semantics:
      //   - boolean flags  → MCP_OAUTH_ENABLED
      //   - "URL is set"   → BREEZE_BILLING_URL, BILLING_SERVICE_URL,
      //                      S3_BUCKET, CLOUDFLARE_API_TOKEN
      //   - explicit value → EMAIL_PROVIDER=resend|smtp|mailgun
      const truthyFlag = (raw: string | undefined): boolean =>
        ['true', '1', 'yes', 'on'].includes((raw ?? '').trim().toLowerCase());

      // OAuth (MCP_OAUTH_ENABLED)
      const mcpOauthEnabled = truthyFlag(data.MCP_OAUTH_ENABLED);
      requireIf(
        mcpOauthEnabled,
        'OAUTH_JWKS_PRIVATE_JWK',
        data.OAUTH_JWKS_PRIVATE_JWK,
        'MCP_OAUTH_ENABLED=true (JWT signing material for /oauth/* endpoints)',
        ctx,
      );
      requireIf(
        mcpOauthEnabled,
        'OAUTH_COOKIE_SECRET',
        data.OAUTH_COOKIE_SECRET,
        'MCP_OAUTH_ENABLED=true (oidc-provider session/interaction cookie signing)',
        ctx,
      );

      // Billing (breeze-billing service-to-service)
      const breezeBillingEnabled = Boolean(data.BREEZE_BILLING_URL?.trim());
      requireIf(
        breezeBillingEnabled,
        'BREEZE_BILLING_API_KEY',
        data.BREEZE_BILLING_API_KEY,
        'BREEZE_BILLING_URL is set (service-to-service auth to breeze-billing)',
        ctx,
      );

      // Billing (AI cost tracker — partner-credits API)
      const partnerBillingEnabled = Boolean(data.BILLING_SERVICE_URL?.trim());
      requireIf(
        partnerBillingEnabled,
        'BILLING_SERVICE_API_KEY',
        data.BILLING_SERVICE_API_KEY,
        'BILLING_SERVICE_URL is set (partner AI-credits check/deduct)',
        ctx,
      );

      // S3 / object storage (S3_BUCKET as indicator)
      const s3Enabled = Boolean(data.S3_BUCKET?.trim());
      requireIf(
        s3Enabled,
        'S3_ACCESS_KEY',
        data.S3_ACCESS_KEY,
        'S3_BUCKET is set (object-storage uploads/presigned URLs)',
        ctx,
      );
      requireIf(
        s3Enabled,
        'S3_SECRET_KEY',
        data.S3_SECRET_KEY,
        'S3_BUCKET is set (object-storage uploads/presigned URLs)',
        ctx,
      );

      // Email — only enforced when EMAIL_PROVIDER explicitly picks a backend.
      // 'auto' / unset leaves the system in best-effort mode (system.ts will
      // mark email as `configured: false` and downstream code degrades).
      const emailProvider = (data.EMAIL_PROVIDER ?? '').trim().toLowerCase();
      requireIf(
        emailProvider === 'resend',
        'RESEND_API_KEY',
        data.RESEND_API_KEY,
        'EMAIL_PROVIDER=resend',
        ctx,
      );
      requireIf(
        emailProvider === 'smtp',
        'SMTP_HOST',
        data.SMTP_HOST,
        'EMAIL_PROVIDER=smtp',
        ctx,
      );
      requireIf(
        emailProvider === 'mailgun',
        'MAILGUN_API_KEY',
        data.MAILGUN_API_KEY,
        'EMAIL_PROVIDER=mailgun',
        ctx,
      );
      requireIf(
        emailProvider === 'mailgun',
        'MAILGUN_DOMAIN',
        data.MAILGUN_DOMAIN,
        'EMAIL_PROVIDER=mailgun',
        ctx,
      );

      // Partner sending domains. KEYED ON EMAIL_DOMAINS_PROVIDER ONLY — never
      // on EMAIL_PROVIDER. A requireIf(EMAIL_PROVIDER === 'resend', …) here
      // would refuse boot on every Resend self-host that upgrades, which is the
      // exact promise spec §11 makes.
      const emailDomainsProviderProd = (data.EMAIL_DOMAINS_PROVIDER ?? '').trim().toLowerCase();
      requireIf(
        emailDomainsProviderProd === 'resend',
        'EMAIL_DOMAINS_RESEND_API_KEY',
        data.EMAIL_DOMAINS_RESEND_API_KEY,
        'EMAIL_DOMAINS_PROVIDER=resend (a full_access key; a sending-only key cannot manage domains)',
        ctx,
      );
      if (emailDomainsProviderProd === 'fake') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['EMAIL_DOMAINS_PROVIDER'],
          message:
            'EMAIL_DOMAINS_PROVIDER=fake is refused in production. The fake provider verifies domains deterministically and sends nothing real; it exists for unit, integration, E2E and wt-stack runs only. Use `resend`, `static`, or leave it unset.',
        });
      }

      // Cloudflare mTLS (CLOUDFLARE_API_TOKEN as indicator)
      const cfMtlsEnabled = Boolean(data.CLOUDFLARE_API_TOKEN?.trim());
      requireIf(
        cfMtlsEnabled,
        'CLOUDFLARE_ZONE_ID',
        data.CLOUDFLARE_ZONE_ID,
        'CLOUDFLARE_API_TOKEN is set (mTLS issuance against the configured zone)',
        ctx,
      );

      // Delegant M365 helpdesk (DELEGANT_BASE_URL as indicator). When the
      // feature is soft-enabled, all transport + principal-signing material is
      // required; a partial config mints an empty/invalid principal JWT and
      // auth_fails at first M365 tool call instead of failing at boot.
      const delegantEnabled = Boolean(data.DELEGANT_BASE_URL?.trim());
      requireIf(
        delegantEnabled,
        'DELEGANT_SERVICE_TOKEN',
        data.DELEGANT_SERVICE_TOKEN,
        'DELEGANT_BASE_URL is set (service-to-service auth to Delegant)',
        ctx,
      );
      requireIf(
        delegantEnabled,
        'DELEGANT_PRINCIPAL_SIGNING_KEY',
        data.DELEGANT_PRINCIPAL_SIGNING_KEY,
        'DELEGANT_BASE_URL is set (Ed25519 PKCS8 key that signs the principal JWT)',
        ctx,
      );
      requireIf(
        delegantEnabled,
        'DELEGANT_PRINCIPAL_KID',
        data.DELEGANT_PRINCIPAL_KID,
        'DELEGANT_BASE_URL is set (key id Delegant uses to verify the principal JWT)',
        ctx,
      );
    }

    // CF Access JWT trust (Discussion #702). Independent of NODE_ENV: the
    // feature is opt-in via CF_ACCESS_TRUST_ENABLED, and when enabled the
    // team domain and AUD are load-bearing for verifying the JWT. Validate
    // anywhere the flag is on so dev misconfig is caught at boot.
    const cfAccessTrustRaw = (data.CF_ACCESS_TRUST_ENABLED ?? '').trim().toLowerCase();
    if (cfAccessTrustRaw && !['', 'false', '0', 'no', 'off'].includes(cfAccessTrustRaw)) {
      if (!['true', '1', 'yes', 'on'].includes(cfAccessTrustRaw)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CF_ACCESS_TRUST_ENABLED'],
          message:
            'CF_ACCESS_TRUST_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set.',
        });
      } else {
        const teamDomain = data.CF_ACCESS_TEAM_DOMAIN ?? '';
        if (!teamDomain) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['CF_ACCESS_TEAM_DOMAIN'],
            message:
              'CF_ACCESS_TEAM_DOMAIN is required when CF_ACCESS_TRUST_ENABLED is true (e.g. example.cloudflareaccess.com, no scheme).',
          });
        } else if (!canonicalCfAccessTeamDomain(teamDomain)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['CF_ACCESS_TEAM_DOMAIN'],
            message:
              'CF_ACCESS_TEAM_DOMAIN must be the canonical lowercase bare Cloudflare team hostname (e.g. example.cloudflareaccess.com), with no credentials, port, path, query, or fragment.',
          });
        }
        const aud = (data.CF_ACCESS_AUD ?? '').trim();
        if (!aud) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['CF_ACCESS_AUD'],
            message:
              'CF_ACCESS_AUD is required when CF_ACCESS_TRUST_ENABLED is true. Get the application AUD tag from the Cloudflare Zero Trust dashboard.',
          });
        }
        const trustsMfaRaw = (data.CF_ACCESS_TRUSTS_MFA ?? '').trim().toLowerCase();
        const cfBoolValues = new Set(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off']);
        if (trustsMfaRaw && !cfBoolValues.has(trustsMfaRaw)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['CF_ACCESS_TRUSTS_MFA'],
            message:
              'CF_ACCESS_TRUSTS_MFA must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false (does not satisfy MFA).',
          });
        }
      }
    }

    const authTerminalPreparationFlagValues = new Set([
      'true', 'false', '1', '0', 'yes', 'no', 'on', 'off',
    ]);
    const terminalPreparationRaw = (
      data.AUTH_BROWSER_TERMINAL_PREPARATION_ENABLED ?? ''
    ).trim().toLowerCase();
    if (
      terminalPreparationRaw
      && !authTerminalPreparationFlagValues.has(terminalPreparationRaw)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['AUTH_BROWSER_TERMINAL_PREPARATION_ENABLED'],
        message:
          'AUTH_BROWSER_TERMINAL_PREPARATION_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set.',
      });
    }

    // AGENT_AUTO_PROMOTE (controlled fleet rollout). Independent of NODE_ENV —
    // the value silently governs whether a sync promotes the fleet, so a typo
    // (e.g. AGENT_AUTO_PROMOTE=falze, which parses as truthy → still
    // auto-promotes) must be caught at boot rather than surprising an operator
    // who believed they had disabled auto-promotion. Empty/unset is allowed
    // (defaults to true). Mirrors getAgentAutoPromote() in binarySource.ts.
    const autoPromoteRaw = (data.AGENT_AUTO_PROMOTE ?? '').trim().toLowerCase();
    const boolValues = new Set(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off']);
    if (autoPromoteRaw && !boolValues.has(autoPromoteRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['AGENT_AUTO_PROMOTE'],
        message:
          'AGENT_AUTO_PROMOTE must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to true (sync immediately becomes the fleet upgrade target). Set false to require explicit promotion via POST /agent-versions/promote.',
      });
    }

    // AGENT_EDITION_AUTO_MIGRATE_ENABLED (auto edition migration, #4072).
    // Same treatment and reasoning as AGENT_AUTO_PROMOTE above.
    const autoMigrateRaw = (data.AGENT_EDITION_AUTO_MIGRATE_ENABLED ?? '').trim().toLowerCase();
    if (autoMigrateRaw && !boolValues.has(autoMigrateRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['AGENT_EDITION_AUTO_MIGRATE_ENABLED'],
        message:
          'AGENT_EDITION_AUTO_MIGRATE_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. ' +
          'Defaults to false (no automatic edition-migration dispatch).',
      });
    }

    // OAUTH_CIMD_ENABLED / OAUTH_CIMD_ALLOWED_HOSTS (B-W03 #6157). A typo in
    // the allowlist would otherwise fail closed at runtime with no boot error.
    const cimdEnabledRaw = (data.OAUTH_CIMD_ENABLED ?? '').trim().toLowerCase();
    if (cimdEnabledRaw && !boolValues.has(cimdEnabledRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OAUTH_CIMD_ENABLED'],
        message: 'OAUTH_CIMD_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false.',
      });
    }
    const cimdHosts = parseCimdAllowedHosts(data.OAUTH_CIMD_ALLOWED_HOSTS);
    if (!cimdHosts.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OAUTH_CIMD_ALLOWED_HOSTS'],
        message: `OAUTH_CIMD_ALLOWED_HOSTS must be a comma-separated list of hostnames or .suffix entries (no scheme, path, port or wildcard): ${cimdHosts.reason}.`,
      });
    }

    // MCP_STATELESS_ENABLED (B-W03 #6157). Same treatment as AGENT_AUTO_PROMOTE.
    const mcpStatelessRaw = (data.MCP_STATELESS_ENABLED ?? '').trim().toLowerCase();
    if (mcpStatelessRaw && !boolValues.has(mcpStatelessRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MCP_STATELESS_ENABLED'],
        message:
          'MCP_STATELESS_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. ' +
          'Defaults to false (the MCP server answers only the initialize-based protocol versions).',
      });
    }

    // MCP_TIER3_INTENTS_ENABLED (B-W04 #6158): boolean typo guard.
    const mcpIntentsRaw = (data.MCP_TIER3_INTENTS_ENABLED ?? '').trim().toLowerCase();
    if (mcpIntentsRaw && !boolValues.has(mcpIntentsRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MCP_TIER3_INTENTS_ENABLED'],
        message:
          'MCP_TIER3_INTENTS_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. ' +
          'Defaults to false (Tier-3 over MCP keeps the MCP_APPROVAL_REQUIRED refusal).',
      });
    }
    // MCP_APPS_ENABLED (B-W05 #6159): boolean typo guard.
    const mcpAppsRaw = (data.MCP_APPS_ENABLED ?? '').trim().toLowerCase();
    if (mcpAppsRaw && !boolValues.has(mcpAppsRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MCP_APPS_ENABLED'],
        message:
          'MCP_APPS_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. ' +
          'Defaults to false (no MCP Apps view is advertised or served).',
      });
    }
    // MCP_TASKS_ENABLED (B-W06 #6160): boolean typo guard.
    const mcpTasksRaw = (data.MCP_TASKS_ENABLED ?? '').trim().toLowerCase();
    if (mcpTasksRaw && !boolValues.has(mcpTasksRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MCP_TASKS_ENABLED'],
        message:
          'MCP_TASKS_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. ' +
          'Defaults to false (Tier-3 calls keep the pending_approval result; no Tasks extension is advertised).',
      });
    }
    for (const knob of [
      'MCP_INTENT_MAX_LIVE_PER_PRINCIPAL',
      'MCP_INTENT_CREATES_PER_HOUR',
      'MCP_INTENT_CREATES_PER_USER_PER_HOUR',
      'MCP_APPROVAL_WAIT_MS',
      'MCP_APPROVAL_WAITS_PER_PRINCIPAL',
      'MCP_TASK_PENDING_POLL_INTERVAL_MS',
      'MCP_TASK_POLL_INTERVAL_MS',
      'MCP_TASK_TTL_GRACE_MS',
    ] as const) {
      const raw = (data[knob] ?? '').trim();
      if (raw && (!/^\d+$/.test(raw) || Number(raw) < 1)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [knob],
          message: `${knob} must be a positive integer when set.`,
        });
      }
    }

    // ABUSE_SIGNALS_ENABLED (signup-abuse detection). Same treatment and same
    // reasoning as AGENT_AUTO_PROMOTE above: independent of NODE_ENV, because
    // the value silently governs whether the subsystem runs at all. A typo
    // (ABUSE_SIGNALS_ENABLED=ture / =enabled) used to read as "off" on the
    // envFlag path, so an operator who believed they had detection ENABLED got
    // a hosted deployment quietly not policing its signups — and the only
    // artifact was one `[AbuseSignals] Disabled` line at boot. abuseSignalsEnabled()
    // now falls back to the IS_HOSTED default on such a value, but the boot
    // refusal here is what actually surfaces the typo to the operator.
    // Empty/unset is allowed: both compose files inject
    // `${ABUSE_SIGNALS_ENABLED:-}`, so "" is the common case and means unset
    // (defaults to IS_HOSTED). Mirrors abuseSignalsEnabled() in env.ts.
    const abuseSignalsRaw = (data.ABUSE_SIGNALS_ENABLED ?? '').trim().toLowerCase();
    if (abuseSignalsRaw && !boolValues.has(abuseSignalsRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ABUSE_SIGNALS_ENABLED'],
        message:
          'ABUSE_SIGNALS_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to the value of IS_HOSTED — signup-abuse detection is ON for a hosted deployment and OFF for a self-hosted one. Set true to opt a self-hosted multi-tenant service in, or false to switch a hosted deployment off.',
      });
    }

    // BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED (#1374 L4 attestation gate).
    // Same treatment as AGENT_AUTO_PROMOTE above. The runtime reader keeps
    // enforcement ON for an unrecognized value (fail closed), so the ONLY
    // symptom of a typo without this guard would be an operator who believes
    // they performed a break-glass revert and did not.
    const attestationEnforcedRaw = (
      data.BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED ?? ''
    ).trim().toLowerCase();
    if (attestationEnforcedRaw && !boolValues.has(attestationEnforcedRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED'],
        message:
          'BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED must be a boolean (true/false, 1/0, yes/no, on/off) when set. ' +
          'Defaults to true (an L4/critical-tier approval requires a trusted platform_bound_basis). ' +
          'Set false ONLY as a break-glass revert — it re-opens the critical-tier bypass for every legacy mobile approver key.',
      });
    }

    // REMOTE_DESKTOP_FENCE_REQUIRED (remote desktop start fence). Same
    // treatment as BREEZE_AUTHENTICATOR_ATTESTATION_ENFORCED: the runtime
    // reader keeps the fence required for an unrecognized value.
    const fenceRequiredRaw = (data.REMOTE_DESKTOP_FENCE_REQUIRED ?? '').trim().toLowerCase();
    if (fenceRequiredRaw && !boolValues.has(fenceRequiredRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['REMOTE_DESKTOP_FENCE_REQUIRED'],
        message:
          'REMOTE_DESKTOP_FENCE_REQUIRED must be a boolean (true/false, 1/0, yes/no, on/off) when set. ' +
          'Defaults to true (remote desktop requires an agent with the start fence, v0.114.0 or later). ' +
          'Set false only while agents older than v0.114.0 are still updating.',
      });
    }

    // EVENT_DISPATCH_MODE / EVENT_DISPATCH_QUEUE_SUBSCRIBERS (durable event
    // dispatch, wave 3.5c, #4085). Unlike ABUSE_SIGNALS_ENABLED above, an
    // unrecognized mode is a HARD error here, not a warning-and-fallback: boot
    // refusal beats a silent fallback in prod, because eventDispatchMode()'s
    // fallback-to-off is the reader's last line of defense for a process that
    // skipped this validator, not a substitute for catching the typo here.
    const eventDispatchModeRaw = (data.EVENT_DISPATCH_MODE ?? '').trim().toLowerCase();
    const eventDispatchModeValues = new Set(['', 'off', 'shadow', 'enforce']);
    if (!eventDispatchModeValues.has(eventDispatchModeRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['EVENT_DISPATCH_MODE'],
        message:
          'EVENT_DISPATCH_MODE must be one of off, shadow, enforce (or unset, which defaults to off) — see eventDispatchMode() in env.ts.',
      });
    }
    const eventDispatchSubscribersRaw = (data.EVENT_DISPATCH_QUEUE_SUBSCRIBERS ?? '').trim();
    const eventDispatchSubscriberIds = eventDispatchSubscribersRaw
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    for (const id of eventDispatchSubscriberIds) {
      if (!isSubscriberId(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['EVENT_DISPATCH_QUEUE_SUBSCRIBERS'],
          message: `EVENT_DISPATCH_QUEUE_SUBSCRIBERS contains unknown subscriber id "${id}" — known ids: ${EVENT_SUBSCRIBER_IDS.join(', ')}.`,
        });
      }
    }
    // enforce with an empty cohort is not an error — it degenerates to
    // "everyone stays local", same as off — but is very likely a
    // misconfiguration (the operator meant to enforce SOMETHING), so warn.
    if (eventDispatchModeRaw === 'enforce' && eventDispatchSubscriberIds.length === 0) {
      console.warn(
        '[config] EVENT_DISPATCH_MODE=enforce but EVENT_DISPATCH_QUEUE_SUBSCRIBERS is empty — no subscriber will deliver via the queue.',
      );
    }

    // BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED (wave 5 Part B, #3827). Sub-flag
    // of BREEZE_AI_AGENTS_ENABLED gating attemptPolicyDecision — unattended
    // policy-decided authorization of a supervised-scope action-intent, no
    // human fanout. Same treatment as AGENT_AUTO_PROMOTE/ABUSE_SIGNALS_ENABLED
    // above: a typo must be caught at boot rather than silently reading as
    // off at the envFlag reader. Empty/unset is allowed (defaults to false —
    // dark-ship). Mirrors policyDecideEnabled() in env.ts.
    const policyDecideRaw = (data.BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED ?? '').trim().toLowerCase();
    if (policyDecideRaw && !boolValues.has(policyDecideRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED'],
        message:
          'BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false (unattended policy-decided authorization is dark).',
      });
    }

    // PARTNER_TRUST_FRAUD_FLAGS_ENABLED (billing#51). A typo must fail boot
    // rather than silently leave the consumer off. Mirrors
    // billingFraudFlagsEnabled() in env.ts.
    const fraudFlagsRaw = (data.PARTNER_TRUST_FRAUD_FLAGS_ENABLED ?? '').trim().toLowerCase();
    if (fraudFlagsRaw && !boolValues.has(fraudFlagsRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PARTNER_TRUST_FRAUD_FLAGS_ENABLED'],
        message:
          'PARTNER_TRUST_FRAUD_FLAGS_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false (billing fraud flags restrict no partner).',
      });
    }

    // TOOL_SOURCES_ENABLED (Task A7, tool-catalog W1). Same treatment as
    // BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED above: a typo must be caught at
    // boot rather than silently reading as off. Mirrors toolSourcesEnabled()
    // in env.ts.
    const toolSourcesRaw = (data.TOOL_SOURCES_ENABLED ?? '').trim().toLowerCase();
    if (toolSourcesRaw && !boolValues.has(toolSourcesRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TOOL_SOURCES_ENABLED'],
        message:
          'TOOL_SOURCES_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false (the tool-catalog / tool-sources feature is dark).',
      });
    }

    // FLOWS_ENABLED (Tool Catalog W3, #5218). Same treatment as
    // TOOL_SOURCES_ENABLED: a typo must fail boot rather than read as off.
    const flowsRaw = (data.FLOWS_ENABLED ?? '').trim().toLowerCase();
    if (flowsRaw && !boolValues.has(flowsRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['FLOWS_ENABLED'],
        message:
          'FLOWS_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to true (set false to keep Flows off).',
      });
    }

    // LEARNED_NETWORKS_INGEST_ENABLED: learned-network heartbeat ingest kill
    // switch; a typo must fail boot rather than silently read as off.
    const learnedIngestRaw = (data.LEARNED_NETWORKS_INGEST_ENABLED ?? '').trim().toLowerCase();
    if (learnedIngestRaw && !boolValues.has(learnedIngestRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['LEARNED_NETWORKS_INGEST_ENABLED'],
        message:
          'LEARNED_NETWORKS_INGEST_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to true (set false to stop learned-network ingest).',
      });
    }

    // TOOL_SOURCES_ALLOW_PRIVATE_EGRESS (Task A7). Same boolean-format check,
    // plus a hosted refusal: a tool source that can reach a private/
    // loopback/link-local address from the shared hosted egress path is an
    // SSRF vector against other partners, so this is self-hosted-only.
    const toolSourcesPrivateEgressRaw = (data.TOOL_SOURCES_ALLOW_PRIVATE_EGRESS ?? '').trim().toLowerCase();
    if (toolSourcesPrivateEgressRaw && !boolValues.has(toolSourcesPrivateEgressRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TOOL_SOURCES_ALLOW_PRIVATE_EGRESS'],
        message:
          'TOOL_SOURCES_ALLOW_PRIVATE_EGRESS must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false.',
      });
    } else if (
      ['true', '1', 'yes', 'on'].includes(toolSourcesPrivateEgressRaw)
      && ['true', '1', 'yes', 'on'].includes((data.IS_HOSTED ?? '').trim().toLowerCase())
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TOOL_SOURCES_ALLOW_PRIVATE_EGRESS'],
        message:
          'TOOL_SOURCES_ALLOW_PRIVATE_EGRESS=true is refused on a hosted deployment (IS_HOSTED=true) — private/loopback egress from a shared hosted tool source is an SSRF vector against other partners. Self-hosted deployments only.',
      });
    }

    // Execution plane W01 (spec §8). Same class as the two flags above.
    const regionRaw = (data.BREEZE_REGION ?? '').trim().toLowerCase();
    if (regionRaw && regionRaw !== 'eu' && regionRaw !== 'us') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_REGION'],
        message: 'BREEZE_REGION must be "eu" or "us" when set (hosted regions are single-region deployments). Defaults to "us".',
      });
    }
    const workspaceRaw = (data.BREEZE_AI_WORKSPACE_ENABLED ?? '').trim().toLowerCase();
    if (workspaceRaw && !boolValues.has(workspaceRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_AI_WORKSPACE_ENABLED'],
        message: 'BREEZE_AI_WORKSPACE_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false (the workspace lane and artifact capture are dark).',
      });
    }
    // Vendor updates (#11065). The lab override opens closed firmware gates, so it
    // stays out of production. An unknown lane in the kill switch would stop nothing
    // and look like it had, so a typo refuses the boot.
    const oemFlag = (data.BREEZE_OEM_UPDATES_ENABLED ?? '').trim().toLowerCase();
    if (oemFlag && !boolValues.has(oemFlag)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_OEM_UPDATES_ENABLED'],
        message: 'BREEZE_OEM_UPDATES_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false.',
      });
    }
    const browserDesktopFlag = (data.BREEZE_BROWSER_DESKTOP_ENABLED ?? '').trim().toLowerCase();
    if (browserDesktopFlag && !boolValues.has(browserDesktopFlag)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_BROWSER_DESKTOP_ENABLED'],
        message: 'BREEZE_BROWSER_DESKTOP_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false.',
      });
    }
    if (isProduction && (data.BREEZE_OEM_UPDATES_LAB_DEVICE_IDS ?? '').trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_OEM_UPDATES_LAB_DEVICE_IDS'],
        message: 'BREEZE_OEM_UPDATES_LAB_DEVICE_IDS must not be set in production: it opens closed vendor update gates and is for lab devices only.',
      });
    }
    // An empty allowlist means every partner, so a value that parses to nothing
    // would open the feature to everyone while looking like a restriction.
    const oemAllowlistRaw = (data.BREEZE_OEM_UPDATES_PARTNER_ALLOWLIST ?? '').trim();
    if (oemAllowlistRaw && !oemAllowlistRaw.split(',').some((id) => id.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_OEM_UPDATES_PARTNER_ALLOWLIST'],
        message: 'BREEZE_OEM_UPDATES_PARTNER_ALLOWLIST names no partner. Leave it unset to allow every partner.',
      });
    }
    const unknownOemLanes = (data.BREEZE_OEM_UPDATES_DISABLED_LANES ?? '')
      .split(',')
      .map((lane) => lane.trim().toLowerCase())
      .filter((lane) => lane && !(OEM_LANES as readonly string[]).includes(lane));
    if (unknownOemLanes.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_OEM_UPDATES_DISABLED_LANES'],
        message: `BREEZE_OEM_UPDATES_DISABLED_LANES names unknown lanes: ${unknownOemLanes.join(', ')}. Known lanes: ${OEM_LANES.join(', ')}.`,
      });
    }

    // Vendor canary: empty is off for everyone, so a blank is harmless, but a value
    // that is not a list of partner UUIDs, or names too many, refuses the boot.
    const canaryRaw = (data.BREEZE_VENDOR_CANARY_PARTNER_IDS ?? '').trim();
    if (canaryRaw) {
      const ids = canaryRaw.split(',').map((id) => id.trim()).filter(Boolean);
      const malformed = ids.filter((id) => !CANONICAL_UUID.test(id));
      if (ids.length === 0 || malformed.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['BREEZE_VENDOR_CANARY_PARTNER_IDS'],
          message: 'BREEZE_VENDOR_CANARY_PARTNER_IDS must be comma-separated partner UUIDs. Leave it unset to keep every vendor canary off.',
        });
      } else if (ids.length > VENDOR_CANARY_MAX_PARTNERS) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['BREEZE_VENDOR_CANARY_PARTNER_IDS'],
          message: `BREEZE_VENDOR_CANARY_PARTNER_IDS names ${ids.length} partners; at most ${VENDOR_CANARY_MAX_PARTNERS} are allowed.`,
        });
      }
    }
    const knownPairs = new Set(knownVendorPairs());
    const unknownCanaryPairs = (data.BREEZE_VENDOR_CANARY_DISABLED ?? '')
      .split(',')
      .map((pair) => pair.trim().toLowerCase())
      .filter((pair) => pair && !knownPairs.has(pair));
    if (unknownCanaryPairs.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_VENDOR_CANARY_DISABLED'],
        message: `BREEZE_VENDOR_CANARY_DISABLED names unknown pairs: ${unknownCanaryPairs.join(', ')}. Known pairs: ${[...knownPairs].join(', ')}.`,
      });
    }

    const wispRaw = (data.BREEZE_WISP_ENABLED ?? '').trim().toLowerCase();
    if (wispRaw && !boolValues.has(wispRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_WISP_ENABLED'],
        message: 'BREEZE_WISP_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false (Wisp is dark).',
      });
    }
    const wispEvidenceRaw = (data.BREEZE_WISP_EVIDENCE_ENABLED ?? '').trim().toLowerCase();
    if (wispEvidenceRaw && !boolValues.has(wispEvidenceRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_WISP_EVIDENCE_ENABLED'],
        message: 'BREEZE_WISP_EVIDENCE_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false.',
      });
    }
    const wispActRaw = (data.BREEZE_WISP_ASSESSMENT_ACT_ENABLED ?? '').trim().toLowerCase();
    if (wispActRaw && !boolValues.has(wispActRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_WISP_ASSESSMENT_ACT_ENABLED'],
        message: 'BREEZE_WISP_ASSESSMENT_ACT_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false.',
      });
    }
    const wispActOrgsRaw = (data.BREEZE_WISP_ACT_ORG_IDS ?? '').trim();
    if (wispActOrgsRaw) {
      const entries = wispActOrgsRaw.split(',').map((id) => id.trim()).filter(Boolean);
      if (entries.length === 0 || entries.some((id) => !CANONICAL_UUID.test(id))) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['BREEZE_WISP_ACT_ORG_IDS'],
          message: 'BREEZE_WISP_ACT_ORG_IDS must be a comma-separated list of organization UUIDs. Leave it empty to keep Wisp acting off for every organization.',
        });
      }
    }
    const blobBackendRaw = (data.ARTIFACT_BLOB_BACKEND ?? '').trim().toLowerCase();
    if (blobBackendRaw && blobBackendRaw !== 's3') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ARTIFACT_BLOB_BACKEND'],
        message: blobBackendRaw === 'db'
          ? 'ARTIFACT_BLOB_BACKEND=db is not available in v1 — there is no generic blob table. Use "s3" (MinIO works locally through S3_ENDPOINT).'
          : 'ARTIFACT_BLOB_BACKEND must be "s3" when set.',
      });
    }
    // With the lane switched on for a hosted region, the blob store for THAT
    // region must be reachable, or the first oversized tool result becomes an
    // `artifact_store_unavailable` error for every technician (spec §9).
    const workspaceOn = boolValues.has(workspaceRaw) && ['true', '1', 'yes', 'on'].includes(workspaceRaw);
    const hostedOn = ['true', '1', 'yes', 'on'].includes((data.IS_HOSTED ?? '').trim().toLowerCase());
    if (workspaceOn && hostedOn) {
      const region = regionRaw === 'eu' ? 'EU' : 'US';
      const bucket = (data[`ARTIFACT_S3_BUCKET_${region}` as 'ARTIFACT_S3_BUCKET_EU' | 'ARTIFACT_S3_BUCKET_US'] ?? '').trim() || (data.S3_BUCKET ?? '').trim();
      const accessKey = (data.ARTIFACT_S3_ACCESS_KEY ?? '').trim() || (data.S3_ACCESS_KEY ?? '').trim();
      const secretKey = (data.ARTIFACT_S3_SECRET_KEY ?? '').trim() || (data.S3_SECRET_KEY ?? '').trim();
      if (!bucket || !accessKey || !secretKey) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [`ARTIFACT_S3_BUCKET_${region}`],
          message: `BREEZE_AI_WORKSPACE_ENABLED=true on a hosted deployment requires an artifact blob store for region ${region.toLowerCase()}: set ARTIFACT_S3_BUCKET_${region} (or S3_BUCKET) plus ARTIFACT_S3_ACCESS_KEY/ARTIFACT_S3_SECRET_KEY (or S3_ACCESS_KEY/S3_SECRET_KEY).`,
        });
      }
    }

    // BREEZE_AI_ARTIFACT_CAPTURE_ENABLED (#6732): large-tool-result capture
    // independent of the workspace lane. Typo must fail at boot (reads as off
    // otherwise), and `true` needs a reachable blob store on ANY deployment —
    // otherwise every oversized tool result becomes artifact_store_unavailable.
    const captureRaw = (data.BREEZE_AI_ARTIFACT_CAPTURE_ENABLED ?? '').trim().toLowerCase();
    if (captureRaw && !boolValues.has(captureRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_AI_ARTIFACT_CAPTURE_ENABLED'],
        message: 'BREEZE_AI_ARTIFACT_CAPTURE_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false (large tool results are truncated, not stored).',
      });
    }
    if (['true', '1', 'yes', 'on'].includes(captureRaw) && !(workspaceOn && hostedOn)) {
      const capRegion = regionRaw === 'eu' ? 'EU' : 'US';
      const capBucket = (data[`ARTIFACT_S3_BUCKET_${capRegion}` as 'ARTIFACT_S3_BUCKET_EU' | 'ARTIFACT_S3_BUCKET_US'] ?? '').trim() || (data.S3_BUCKET ?? '').trim();
      const capAccess = (data.ARTIFACT_S3_ACCESS_KEY ?? '').trim() || (data.S3_ACCESS_KEY ?? '').trim();
      const capSecret = (data.ARTIFACT_S3_SECRET_KEY ?? '').trim() || (data.S3_SECRET_KEY ?? '').trim();
      if (!capBucket || !capAccess || !capSecret) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['BREEZE_AI_ARTIFACT_CAPTURE_ENABLED'],
          message: `BREEZE_AI_ARTIFACT_CAPTURE_ENABLED=true requires an artifact blob store: set ARTIFACT_S3_BUCKET_${capRegion} (or S3_BUCKET) plus ARTIFACT_S3_ACCESS_KEY/ARTIFACT_S3_SECRET_KEY (or S3_ACCESS_KEY/S3_SECRET_KEY).`,
        });
      }
    }

    // BREEZE_AI_SCRIPT_AUTHORING_ENABLED (AI script authoring W01b). Same
    // treatment: a typo must be caught at boot rather than silently reading as
    // off. Mirrors aiScriptAuthoringEnabled() in env.ts.
    const scriptAuthoringRaw = (data.BREEZE_AI_SCRIPT_AUTHORING_ENABLED ?? '').trim().toLowerCase();
    if (scriptAuthoringRaw && !boolValues.has(scriptAuthoringRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_AI_SCRIPT_AUTHORING_ENABLED'],
        message:
          'BREEZE_AI_SCRIPT_AUTHORING_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to true (W03 #5612); set false to keep AI script authoring dark.',
      });
    }

    // TRUST_CF_CONNECTING_IP. Same class as the two flags above: the runtime
    // reader (services/clientIp.ts) treats any unrecognized value as OFF, so a
    // typo on a Cloudflare-fronted deploy silently resolves every client IP from
    // X-Forwarded-For instead of the edge IP — rate limits, audit logs and
    // partner IP allowlists all key off the wrong address. Empty/unset is
    // allowed: both compose files inject the key unconditionally
    // (`${TRUST_CF_CONNECTING_IP:-}` in docker-compose.yml, `${…:-true}` in
    // deploy/docker-compose.prod.yml), so "" is what many stacks actually pass.
    const trustCfRaw = (data.TRUST_CF_CONNECTING_IP ?? '').trim().toLowerCase();
    if (trustCfRaw && !boolValues.has(trustCfRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TRUST_CF_CONNECTING_IP'],
        message:
          'TRUST_CF_CONNECTING_IP must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false (CF-Connecting-IP is ignored). Set true only when the deployment really is behind Cloudflare.',
      });
    }

    // M365_GRAPH_ACTIONS_TOOLS_ENABLED format guard + the APP_ENCRYPTION_KEY_ID
    // pairing rule. The reveal path for m365_reset_password seals its temporary
    // credential with AAD-bound v3 ciphertext and fails CLOSED without a key id,
    // so the credential would be dropped and never revealable — turn that into a
    // boot refusal. Lives here (rather than as a separate post-parse throw in
    // validateConfig) so both keys are schema-declared and the failure joins the
    // aggregated configuration-error report instead of short-circuiting it.
    const graphActionsRaw = (data.M365_GRAPH_ACTIONS_TOOLS_ENABLED ?? '').trim().toLowerCase();
    if (graphActionsRaw && !boolValues.has(graphActionsRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['M365_GRAPH_ACTIONS_TOOLS_ENABLED'],
        message:
          'M365_GRAPH_ACTIONS_TOOLS_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false (Tier-3 M365 write-action tools are dark).',
      });
    }
    if (
      ['true', '1', 'yes', 'on'].includes(graphActionsRaw)
      && !data.APP_ENCRYPTION_KEY_ID?.trim()
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['APP_ENCRYPTION_KEY_ID'],
        message:
          'APP_ENCRYPTION_KEY_ID is required when M365_GRAPH_ACTIONS_TOOLS_ENABLED=true (write-action reveal credentials are sealed with AAD-bound v3 ciphertext).',
      });
    }

    const tenantSyncRaw = (data.M365_TENANT_SYNC_ENABLED ?? '').trim().toLowerCase();
    if (tenantSyncRaw && !boolValues.has(tenantSyncRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['M365_TENANT_SYNC_ENABLED'],
        message:
          'M365_TENANT_SYNC_ENABLED must be a boolean (true/false, 1/0, yes/no, on/off) when set. Defaults to false (the M365 tenant sync ticker and worker are dark).',
      });
    }
    const flowTtlRaw = (data.FLOW_APPROVAL_TTL_HOURS ?? '').trim();
    if (flowTtlRaw && (!/^\d+$/.test(flowTtlRaw) || Number(flowTtlRaw) < 1 || Number(flowTtlRaw) > 168)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['FLOW_APPROVAL_TTL_HOURS'],
        message: 'FLOW_APPROVAL_TTL_HOURS must be an integer between 1 and 168 (hours a parked flow step waits for approval; default 24).',
      });
    }
    for (const [knob, min, max, what] of [
      ['FLOW_MAX_RUNNING_PER_OWNER', 1, 500, 'running flow runs per flow owner; default 20'],
      ['FLOW_RUN_RETENTION_DAYS', 7, 3650, 'days before a finished flow run\'s bodies are pruned; default 90'],
      ['FLOW_WEBHOOK_RATE_PER_MINUTE', 1, 6000, 'inbound webhook deliveries accepted per flow per minute; default 120'],
      ['FLOW_WEBHOOK_DELIVERY_RETENTION_DAYS', 1, 365, 'days a non-accepted flow webhook delivery row is kept; default 30'],
      ['FLOW_FOREACH_MAX_PARALLEL', 1, 10, 'most for-each items one flow step runs at once; default 5'],
    ] as const) {
      const raw = (data[knob] ?? '').trim();
      if (raw && (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [knob],
          message: `${knob} must be an integer between ${min} and ${max} (${what}).`,
        });
      }
    }
    for (const knob of ['M365_SYNC_CONCURRENCY', 'M365_SYNC_MAX_BACKLOG', 'M365_SYNC_TICK_BATCH'] as const) {
      const raw = (data[knob] ?? '').trim();
      if (raw && !/^\d+$/.test(raw)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [knob],
          message: `${knob} must be a positive integer when set.`,
        });
      }
    }

    const xeroDailyRaw = (data.XERO_DAILY_CALL_LIMIT ?? '').trim();
    if (xeroDailyRaw && (!/^\d+$/.test(xeroDailyRaw) || Number(xeroDailyRaw) < 1)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['XERO_DAILY_CALL_LIMIT'],
        message: 'XERO_DAILY_CALL_LIMIT must be a positive integer when set (your Xero tier\'s per-organisation daily call limit; Starter is 1000).',
      });
    }

    // BREEZE_ROLE ↔ APP_ENCRYPTION_KEY_ID pairing (wave 3.5b, #4084). Once a
    // process is split into 'api' or 'worker', cross-process agent command
    // dispatch goes through agentCommandRelay.ts, which seals every relay job
    // with AAD-bound v3 ciphertext and REFUSES to seal without a configured
    // key id (sealRelayCommand throws rather than silently degrading to the
    // AAD-ignoring v1 fallback). Without this check, a 'api'/'worker' split
    // deployment boots clean and then fails every single relay dispatch at
    // runtime with zero boot-time signal — turn that into a boot refusal, same
    // shape as the M365 pairing rule above. 'all' (default) is unaffected: it
    // never takes the relay branch for a locally-connected agent.
    const breezeRoleRaw = (data.BREEZE_ROLE ?? '').trim().toLowerCase();
    // An unrecognised role used to boot as 'all' with a warning, so a typo in
    // a split deployment's role silently started a second all-in-one process.
    if (!['', 'all', 'api', 'worker'].includes(breezeRoleRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_ROLE'],
        message: `BREEZE_ROLE must be one of all, api or worker (got "${breezeRoleRaw}"). In Docker Compose it is set from BREEZE_API_ROLE.`,
      });
    }
    // #13656 W3a1. A slot that cannot be routed to, or a mistyped switch, would
    // otherwise read as unset and show only as viewers that cannot connect.
    const instanceSlotRaw = (data.BREEZE_INSTANCE_SLOT ?? '').trim();
    if (instanceSlotRaw && !isValidInstanceSlot(instanceSlotRaw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_INSTANCE_SLOT'],
        message: 'BREEZE_INSTANCE_SLOT must be 1 to 32 lowercase letters, digits or inner hyphens (for example api-1) when set.',
      });
    }
    const remoteTicketV3Raw = (data.BREEZE_REMOTE_TICKET_V3 ?? '').trim().toLowerCase();
    if (remoteTicketV3Raw && !boolValues.has(remoteTicketV3Raw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_REMOTE_TICKET_V3'],
        message:
          'BREEZE_REMOTE_TICKET_V3 must be a boolean (true/false, 1/0, yes/no, on/off) when set. ' +
          'Defaults to false (viewer tickets are minted in the V2 format).',
      });
    }
    // #14262: a token a deploy tool could guess is refused, not silently ignored.
    // Read only with API slots configured (one process has no drain), so only checked then.
    const drainToken = (data.BREEZE_API_DRAIN_TOKEN ?? '').trim();
    if (drainToken && splitApiSlots(data.BREEZE_API_SLOTS).length > 0 && (drainToken.length < 32 || /\s/.test(drainToken))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BREEZE_API_DRAIN_TOKEN'],
        message: 'BREEZE_API_DRAIN_TOKEN must be at least 32 characters with no whitespace when set (for example `openssl rand -hex 32`).',
      });
    }
    // #13656 W3a2. Slot URLs are followed by browsers and viewers, so a list
    // this process cannot serve is refused here and not found out by them.
    const apiSlots = splitApiSlots(data.BREEZE_API_SLOTS);
    if (apiSlots.length > 0) {
      const refuse = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['BREEZE_API_SLOTS'], message });
      if (!apiSlots.every(isRoutableSlot) || new Set(apiSlots).size !== apiSlots.length) {
        refuse(
          'BREEZE_API_SLOTS must list different slot names, separated by commas or spaces, each 1 to '
          + `${ROUTED_SLOT_MAX_LENGTH} lowercase letters, digits or inner hyphens (for example "api-1,api-2").`,
        );
      } else if (breezeRoleRaw !== 'worker') {
        if (!apiSlots.includes(instanceSlotRaw)) {
          refuse('BREEZE_API_SLOTS must include this process\'s own BREEZE_INSTANCE_SLOT: the proxy has no route to it otherwise.');
        }
        if (!['true', '1', 'yes', 'on'].includes(remoteTicketV3Raw)) {
          refuse('BREEZE_API_SLOTS needs BREEZE_REMOTE_TICKET_V3=true: only a V3 viewer ticket names the slot to connect to.');
        }
      }
      // #13656 W4d. The proxy renders its AI route from the same value: a name it
      // has no route to would leave AI sessions on no process at all.
      const aiSlotRaw = trimSlotValue(data.BREEZE_AI_SLOT);
      if (aiSlotRaw && !apiSlots.includes(aiSlotRaw)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['BREEZE_AI_SLOT'],
          message: 'BREEZE_AI_SLOT must be one of the slots in BREEZE_API_SLOTS when set (unset, it is the first of them).',
        });
      }
    }
    if (
      (breezeRoleRaw === 'api' || breezeRoleRaw === 'worker')
      && !data.APP_ENCRYPTION_KEY_ID?.trim()
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['APP_ENCRYPTION_KEY_ID'],
        message:
          'APP_ENCRYPTION_KEY_ID is required when BREEZE_ROLE is "api" or "worker" (the cross-process agent command relay envelope requires AAD-bound v3 ciphertext).',
      });
    }


    // --- Native APNs push (all-or-none) ---
    // Push is optional, so an empty APNS_* set is fine. But a partial set
    // (e.g. team + bundle without the signing key) would silently fail to
    // deliver at first use rather than at boot. If the operator has opted in
    // by setting ANY APNS_* field, require the four credentials. Environment
    // stays optional (defaults to 'production' at the sender). Validated in
    // every NODE_ENV — a half-configured push relay is a bug regardless.
    const apnsFields = [
      data.APNS_AUTH_KEY,
      data.APNS_KEY_ID,
      data.APNS_TEAM_ID,
      data.APNS_BUNDLE_ID,
      data.APNS_ENVIRONMENT,
    ];
    const anyApnsSet = apnsFields.some((v) => v != null && v.trim() !== '');
    if (anyApnsSet) {
      const required: Array<[keyof typeof data, string | undefined]> = [
        ['APNS_AUTH_KEY', data.APNS_AUTH_KEY],
        ['APNS_KEY_ID', data.APNS_KEY_ID],
        ['APNS_TEAM_ID', data.APNS_TEAM_ID],
        ['APNS_BUNDLE_ID', data.APNS_BUNDLE_ID],
      ];
      for (const [key, value] of required) {
        if (!value || value.trim() === '') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key as string],
            message:
              `${key} is required when any APNS_* variable is set. Native APNs push needs APNS_AUTH_KEY (the .p8 PEM), APNS_KEY_ID, APNS_TEAM_ID and APNS_BUNDLE_ID together; APNS_ENVIRONMENT is optional (defaults to production).`,
          });
        }
      }
    }

    // --- Partner sending domains: deployment-mode rules (spec §2.1, §11) ----
    // Outside the isProduction block on purpose: a hosted staging instance must
    // refuse `static` and identical keys exactly as production does, and an
    // unrecognised provider value is a misconfiguration in any NODE_ENV.
    const emailDomainsProvider = (data.EMAIL_DOMAINS_PROVIDER ?? '').trim().toLowerCase();
    if (emailDomainsProvider !== '') {
      const hostedInstance = ['true', '1', 'yes', 'on'].includes((data.IS_HOSTED ?? '').trim().toLowerCase());
      if (!['resend', 'static', 'fake'].includes(emailDomainsProvider)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['EMAIL_DOMAINS_PROVIDER'],
          message: `EMAIL_DOMAINS_PROVIDER must be one of resend, static, fake — got ${JSON.stringify(emailDomainsProvider)}. Leave it unset to keep custom sending domains off (the default).`,
        });
      }
      if (emailDomainsProvider === 'static' && hostedInstance) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['EMAIL_DOMAINS_PROVIDER'],
          message:
            'EMAIL_DOMAINS_PROVIDER=static is refused when IS_HOSTED=true. The static adapter is an OPERATOR ATTESTATION that the instance mail relay may send as the listed domains; on hosted there is no such operator and no DNS proof, so a partner could claim a domain it does not own. Use `resend` on hosted.',
        });
      }
      if (emailDomainsProvider === 'resend') {
        // Resend only has these four. An unrecognised value would sail past boot
        // and then throw from resolveRegion() on the partner's first domain
        // create — a runtime failure for a typo we can catch here. Empty means
        // "use the default" (us-east-1), so it is not an error.
        const region = (data.EMAIL_DOMAINS_REGION ?? '').trim().toLowerCase();
        const RESEND_REGIONS = ['us-east-1', 'eu-west-1', 'sa-east-1', 'ap-northeast-1'];
        if (region !== '' && !RESEND_REGIONS.includes(region)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['EMAIL_DOMAINS_REGION'],
            message: `EMAIL_DOMAINS_REGION must be one of ${RESEND_REGIONS.join(', ')} when EMAIL_DOMAINS_PROVIDER=resend — got ${JSON.stringify(region)}. Leave it unset to use us-east-1.`,
          });
        }

        const platformKey = (data.RESEND_API_KEY ?? '').trim();
        const partnerKey = (data.EMAIL_DOMAINS_RESEND_API_KEY ?? '').trim();
        if (platformKey && partnerKey && platformKey === partnerKey) {
          if (hostedInstance) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['EMAIL_DOMAINS_RESEND_API_KEY'],
              message:
                'EMAIL_DOMAINS_RESEND_API_KEY must differ from RESEND_API_KEY when IS_HOSTED=true. Resend enforces bounce and spam limits ACCOUNT-WIDE, so a partner domain sharing the platform account can pause password-reset and security mail for every tenant. Create a second Resend team for the partner lane.',
            });
          } else {
            console.info(
              '[config] EMAIL_DOMAINS_RESEND_API_KEY matches RESEND_API_KEY — partner-domain mail will share this account\'s sending reputation with platform mail (password resets, security notices). That is supported self-hosted; a second Resend account isolates them.',
            );
          }
        }
      }
    }
  });

// Inferred config type from the schema
export type AppConfig = z.infer<typeof envSchema>;

/**
 * The only `<NAME>_RETENTION_ENFORCE` flags whose code default is `true`
 * (retentionEnforceFromEnv(..., true)): operational telemetry. Every other
 * retention flag defaults to report-only. `jobs/retentionEnforceDefaults.test.ts`
 * scans every call site and fails if this list and the code disagree.
 */
export const RETENTION_ENFORCE_BY_DEFAULT_FLAGS = [
  'AGENT_HEALTH_OBSERVATION_RETENTION_ENFORCE',
  'SOFTWARE_INVENTORY_OBSERVATION_RETENTION_ENFORCE',
  'FILESYSTEM_SNAPSHOT_RETENTION_ENFORCE',
  'USER_NOTIFICATION_READ_RETENTION_ENFORCE',
  // #13202: receipts that only dedupe the agent's resent BitLocker events.
  'RESTART_BITLOCKER_EVENT_RECEIPT_RETENTION_ENFORCE',
] as const;

// ---------------------------------------------------------------------------
// Parse input
// ---------------------------------------------------------------------------

/**
 * Every key declared in `envSchema`, in declaration order.
 *
 * This used to be a second, hand-maintained list of `KEY: env.KEY` lines inside
 * `validateConfig()`. A key declared in the schema but missing from that list
 * was silently never validated: it was `undefined` at parse time, so the schema
 * default always won, an operator typo booted instead of failing, and
 * `getConfig()` reported a value the runtime disagreed with. Seven keys had
 * drifted out of the list, two of them carrying rules that were therefore dead
 * code — `IP_ALLOWLIST_ENFORCEMENT_MODE`'s `z.enum` (issue #2896) and
 * `AGENT_AUTO_PROMOTE`'s boolean typo-guard in the `superRefine` above.
 *
 * Deriving the input from the schema makes that drift structurally impossible:
 * declaring a key in `envObjectSchema` is now the only step required to have it
 * validated.
 *
 * The CONVERSE drift — a variable read straight off `env` inside
 * `validateConfig()`/`collectWarnings()` without ever being declared, so it gets
 * no validation, no default and no place in the contract above — was closed by
 * issue #3374. The last three offenders (`M365_GRAPH_ACTIONS_TOOLS_ENABLED`,
 * `APP_ENCRYPTION_KEY_ID`, `TRUST_CF_CONNECTING_IP`) are now declared, and the
 * `undeclaredEnvReads()` contract test in validate.test.ts fails CI on a new
 * `env.KEY` read written INLINE in either function.
 *
 * That guard is deliberately narrow, so don't read it as "undeclared env reads
 * are now impossible here". Keys reached INDIRECTLY are out of its scope and
 * remain undeclared on purpose: `validateConfig()` hands the whole `env` to the
 * three `validateM365*RuntimeConfigAtBoot()` validators, which parse roughly two
 * dozen executor/descriptor keys lazily and keep them out of `AppConfig`
 * entirely.
 */
export const ENV_SCHEMA_KEYS: readonly string[] = Object.freeze(
  Object.keys(envObjectSchema.shape),
);

/**
 * Builds the exact object `validateConfig()` hands to `safeParse` — one entry
 * per declared schema key, read from `env`. Exported so the drift contract test
 * can assert the parser sees every declared key.
 */
export function buildEnvParseInput(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const input: Record<string, string | undefined> = {};
  for (const key of ENV_SCHEMA_KEYS) {
    input[key] = env[key];
  }
  return input;
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let _config: AppConfig | null = null;

/**
 * Returns the validated config singleton.
 * Throws if called before `validateConfig()`.
 */
export function getConfig(): AppConfig {
  if (!_config) {
    throw new Error('getConfig() called before validateConfig(). Call validateConfig() at startup.');
  }
  return _config;
}

/**
 * True once `validateConfig()` has run SUCCESSFULLY. The singleton is assigned
 * last, after the parse result is checked, so a run that threw on invalid
 * config also leaves this false.
 *
 * Lets a caller that legitimately runs both before and after boot (unit tests,
 * scripts, the integration harness) branch on config availability instead of
 * wrapping `getConfig()` in a `try`/`catch` that would also swallow real errors.
 */
export function isConfigInitialized(): boolean {
  return _config !== null;
}

// ---------------------------------------------------------------------------
// Warnings (non-fatal)
// ---------------------------------------------------------------------------

interface ConfigWarning {
  key: string;
  message: string;
}

const MAX_LOGGED_PREVIEW_TOKENS = 5;
/** Shaped like a feature key (or the `*` some operators try). Anything else is counted, never echoed. */
const LOGGABLE_PREVIEW_TOKEN = /^(?:[a-z0-9_]{1,40}|\*)$/;

function collectWarnings(env: Record<string, string | undefined>): ConfigWarning[] {
  const warnings: ConfigWarning[] = [];
  const nodeEnv = env.NODE_ENV ?? 'development';
  const isProduction = nodeEnv === 'production';

  // BREEZE_PREVIEW_FEATURES un-hides hidden features for testing. It must never
  // fail boot (a graduated key left in an operator's .env must not break an
  // upgrade), so unknown or non-hidden tokens are reported and ignored.
  {
    const preview = parsePreviewFeatures(env.BREEZE_PREVIEW_FEATURES);
    if (preview.keys.length > 0) {
      warnings.push({
        key: 'BREEZE_PREVIEW_FEATURES',
        message: `Unsupported preview features enabled: ${preview.keys.join(', ')}; this lifts the hidden state only, permissions and other switches still apply.`,
      });
    }
    if (preview.ignored.length > 0) {
      // The tokens are operator input that could be anything (a pasted secret): only tokens
      // shaped like a key are echoed, at most a few; the rest are counted.
      const shown = preview.ignored.filter((t) => LOGGABLE_PREVIEW_TOKEN.test(t)).slice(0, MAX_LOGGED_PREVIEW_TOKENS);
      const more = preview.ignored.length - shown.length;
      const listed = shown.length > 0 ? shown.join(', ') : 'none shown';
      warnings.push({
        key: 'BREEZE_PREVIEW_FEATURES',
        message: `BREEZE_PREVIEW_FEATURES ignored unknown or non-hidden keys: ${listed}${more > 0 ? ` (${more} more)` : ''}.`,
      });
    }
  }

  // MCP_UNATTENDED_TIER3_PRINCIPALS lifts interactive approval for the named
  // principals, so a deploy that sets it must say so at boot, and an entry
  // that can never match (a typo) must not look like a working allowlist.
  const { principals: unattendedPrincipals, malformed } = parseUnattendedPrincipals(env.MCP_UNATTENDED_TIER3_PRINCIPALS);
  {
    const wellFormed = [...unattendedPrincipals];
    if (wellFormed.length > 0) {
      warnings.push({
        key: 'MCP_UNATTENDED_TIER3_PRINCIPALS',
        message: `MCP interactive approval is LIFTED for Tier 3 tools for ${wellFormed.length} principal(s): ${wellFormed.join(', ')}. Tier 4, tenant and bootstrap tools stay approval-only.`,
      });
    }
    if (malformed.length > 0) {
      warnings.push({
        key: 'MCP_UNATTENDED_TIER3_PRINCIPALS',
        message: `ignoring ${malformed.length} malformed entr${malformed.length === 1 ? 'y' : 'ies'} that can never match: ${malformed.join(', ')}. Each entry must be api_key:<api key id>, oauth_client_user:<client_id>/<user id> or partner_sp:<partner service principal id>.`,
      });
    }
  }

  // B-W06 (#6160, D-B55): Tasks exist only in the stateless era, so the flag
  // without MCP_STATELESS_ENABLED is a silent no-op — say so at boot.
  {
    const truthy = (v: string | undefined) => ['1', 'true', 'yes', 'on'].includes((v ?? '').trim().toLowerCase());
    if (truthy(env.MCP_TASKS_ENABLED) && !truthy(env.MCP_STATELESS_ENABLED)) {
      warnings.push({
        key: 'MCP_TASKS_ENABLED',
        message: 'is on but MCP_STATELESS_ENABLED is off, so the MCP Tasks extension stays inactive (no task handles, nothing advertised). Turn MCP_STATELESS_ENABLED on with it.',
      });
    }
  }

  // #3363: the mail service ignores a malformed EMAIL_REPLY_TO rather than
  // stop sending, so this is the one place an operator hears about it. The
  // value is not echoed: it is operator input and could be anything pasted.
  if (parseEmailReplyTo(env.EMAIL_REPLY_TO).kind === 'invalid') {
    warnings.push({
      key: 'EMAIL_REPLY_TO',
      message: 'is not a single plain email address (like support@example.com), so it is ignored and platform emails go out with no Reply-To. Remove any display name, angle brackets or second address.',
    });
  }

  // Production: FORCE_HTTPS should be true
  if (isProduction) {
    const forceHttps = (env.FORCE_HTTPS ?? '').trim().toLowerCase();
    if (forceHttps !== 'true' && forceHttps !== '1') {
      warnings.push({
        key: 'FORCE_HTTPS',
        message: 'FORCE_HTTPS is not enabled. HTTPS is strongly recommended in production.',
      });
    }

    // (AGENT_ENROLLMENT_SECRET is now a hard error in production — see the
    // schema superRefine. No warning needed here; the validator throws if
    // it's missing or weak.)

    // Integration compatibility settings ↔ APP_ENCRYPTION_KEY_ID.
    //
    // /integrations/{communication,monitoring,ticketing,psa} seal every
    // credential-shaped provider field with AAD-bound enc:v3 ciphertext and
    // REFUSE to seal without a key id: encryptSecret silently drops the `aad`
    // option and writes non-AAD enc:v1 when none is configured, which would
    // leave the family/organization/path binding absent with nothing to signal
    // it. sealIntegrationSettings therefore throws and the routes return 503.
    //
    // This is a WARNING, not a boot refusal, for the same reason as the
    // TRUST_CF_CONNECTING_IP rule above: hard-failing would break every
    // existing self-hosted upgrade and every fresh guided install.
    // scripts/guided-setup.sh generates APP_ENCRYPTION_KEY but has never
    // generated APP_ENCRYPTION_KEY_ID, so a refusal here would brick installs
    // that are otherwise healthy — the integration compatibility routes are a
    // small, optional surface and are not worth taking the whole API down for.
    // The hosted droplets set the key id; self-hosts generally do not.
    //
    // The failure is therefore deferred and loud at the point of use rather
    // than at boot. Note this is a warning only about the INTEGRATION seal —
    // BREEZE_ROLE api|worker and M365_GRAPH_ACTIONS_TOOLS_ENABLED=true still
    // refuse boot without the key id (see the schema superRefine).
    if (!(env.APP_ENCRYPTION_KEY_ID ?? '').trim()) {
      warnings.push({
        key: 'APP_ENCRYPTION_KEY_ID',
        message:
          'APP_ENCRYPTION_KEY_ID is not set. It is required for integration credential sealing: '
          + 'saving provider credentials on /integrations/{communication,monitoring,ticketing,psa} '
          + 'will return 503 until it is set, because those credentials are sealed with AAD-bound '
          + 'enc:v3 ciphertext and fail closed rather than degrade to unbound enc:v1. Set it '
          + 'alongside APP_ENCRYPTION_KEY and map it through the api service environment block.',
      });
    }

    // SR2-16: a prod deploy that trusts proxy headers but leaves
    // TRUST_CF_CONNECTING_IP off resolves client IPs from X-Forwarded-For only.
    // That is correct for a non-Cloudflare front, but a Cloudflare-fronted
    // deploy that forgets the flag silently loses CF-Connecting-IP attribution —
    // rate limits, audit-log IPs and partner IP allowlists then key off XFF (or
    // the proxy hop if XFF isn't populated). Warn so the flag is a conscious
    // choice; hard-failing would break legitimate non-Cloudflare self-hosters.
    const trustProxy = (env.TRUST_PROXY_HEADERS ?? '').trim().toLowerCase();
    const proxyTrustOn = ['1', 'true', 'yes', 'on'].includes(trustProxy);
    const trustCf = (env.TRUST_CF_CONNECTING_IP ?? '').trim().toLowerCase();
    const cfTrustOff = !['1', 'true', 'yes', 'on'].includes(trustCf);
    if (proxyTrustOn && cfTrustOff) {
      warnings.push({
        key: 'TRUST_CF_CONNECTING_IP',
        message:
          'Proxy header trust is enabled but TRUST_CF_CONNECTING_IP is off, so CF-Connecting-IP is ignored. ' +
          'This is correct for a non-Cloudflare front. If this deployment IS behind Cloudflare, set ' +
          'TRUST_CF_CONNECTING_IP=true — otherwise client IPs (rate limits, audit logs, IP allowlists) resolve ' +
          'from X-Forwarded-For instead of the Cloudflare edge IP.',
      });
    }
  }

  // Warn when 2FA is globally disabled: this neuters ALL requireMfa() step-up
  // gates across the entire API, not just /auth/mfa endpoints. Non-fatal — a
  // self-hosted operator may deliberately run 2FA-off; we must not lock them
  // out. See: Finding #3 (security review May 2026).
  //
  // Mirror envFlag('ENABLE_2FA', true) exactly: it disables on ANY value that
  // isn't in the truthy set (so ENABLE_2FA=disabled / nope also disable 2FA).
  // Match that here so the warning fires for every disabling value, not just
  // the obvious false/0/no/off ones.
  const enable2faRaw = (env.ENABLE_2FA ?? '').trim().toLowerCase();
  const enable2faSetButFalsy =
    enable2faRaw !== '' && !['1', 'true', 'yes', 'on'].includes(enable2faRaw);
  if (enable2faSetButFalsy) {
    warnings.push({
      key: 'ENABLE_2FA',
      message:
        'ENABLE_2FA=false disables ALL requireMfa() step-up gates (admin/abuse, ' +
        'tenant export/erasure, remote access, API keys, SSO, backups) — not just ' +
        'the /auth/mfa endpoints. Strongly discouraged in production.',
    });
  }

  // #6163 — TURN over TLS needs BOTH halves: the bundled coturn only binds
  // TURN_TLS_PORT (default 5349; 443 for 80/443-only sites, #11838) when
  // TURN_TLS_DIR holds a readable certificate, and the API only advertises
  // `turns:` when TURN_TLS_HOST is set. Setting one without the other is silent
  // in production — either a listener nobody is told about, or a `turns:` URL
  // pointing at a port that never came up. coturn cannot warn about the API's
  // half and the API cannot see coturn's, so warn here, where both are visible.
  const turnTlsHost = (env.TURN_TLS_HOST ?? '').trim();
  const turnTlsDir = (env.TURN_TLS_DIR ?? '').trim();
  const turnTlsPort = String(env.TURN_TLS_PORT ?? '').trim() || '5349';
  if (turnTlsHost && !turnTlsDir) {
    warnings.push({
      key: 'TURN_TLS_HOST',
      message:
        'TURN_TLS_HOST is set but TURN_TLS_DIR is not. The API will advertise a ' +
        'turns: URL, but the bundled coturn has no certificate and will not bind ' +
        `${turnTlsPort} — clients get a TURN candidate that never completes a TLS handshake. ` +
        'Set TURN_TLS_DIR, or unset TURN_TLS_HOST. (Ignore this if TLS is ' +
        'terminated by an EXTERNAL TURN server.)',
    });
  }
  if (turnTlsDir && !turnTlsHost) {
    warnings.push({
      key: 'TURN_TLS_DIR',
      message:
        'TURN_TLS_DIR is set but TURN_TLS_HOST is not. coturn will serve TURNS on ' +
        `${turnTlsPort}, but the API never advertises a turns: URL, so no client will ever ` +
        'use it. Set TURN_TLS_HOST to the hostname on the certificate.',
    });
  }
  if (turnTlsHost && !(env.TURN_HOST ?? '').trim()) {
    warnings.push({
      key: 'TURN_TLS_HOST',
      message:
        'TURN_TLS_HOST is set but TURN_HOST is empty. getIceServers() advertises no ' +
        'TURN server at all without TURN_HOST, so turns: will never be offered.',
    });
  }

  // INSTALLER_BOOTSTRAP_TOKEN_TTL_MINUTES is clamped to the 30-day installer
  // maximum when read (services/installerBootstrapToken.ts, via
  // positiveIntEnv). Say so once at boot, so an operator who set a longer
  // value learns it is not in effect. Same integer parse as positiveIntEnv:
  // values it ignores (empty, non-integer) fall back to the default silently.
  const bootstrapTtlRaw = (env.INSTALLER_BOOTSTRAP_TOKEN_TTL_MINUTES ?? '').trim();
  if (/^\d+$/.test(bootstrapTtlRaw)) {
    const bootstrapTtl = Number.parseInt(bootstrapTtlRaw, 10);
    if (bootstrapTtl > MAX_BOOTSTRAP_TOKEN_TTL_MINUTES) {
      warnings.push({
        key: 'INSTALLER_BOOTSTRAP_TOKEN_TTL_MINUTES',
        message:
          `${bootstrapTtl} exceeds the maximum of ${MAX_BOOTSTRAP_TOKEN_TTL_MINUTES} minutes (30 days); ` +
          `installer bootstrap tokens are issued with a ${MAX_BOOTSTRAP_TOKEN_TTL_MINUTES}-minute lifetime.`,
      });
    }
  }

  // TICKET_IMPORT_MAX_BYTES_PER_HOUR (services/migrationWindowLimits.ts) is a
  // plain positive integer number of bytes. positiveIntEnv falls back to the
  // 2 GiB default on anything else (`2e9`, `2GiB`, `2_147_483_648`, `12abc`,
  // `0`); say so once at boot, so the operator learns their value is ignored.
  const importBytesRaw = (env.TICKET_IMPORT_MAX_BYTES_PER_HOUR ?? '').trim();
  if (importBytesRaw !== '' && !(/^\d+$/.test(importBytesRaw) && Number.parseInt(importBytesRaw, 10) > 0)) {
    warnings.push({
      key: 'TICKET_IMPORT_MAX_BYTES_PER_HOUR',
      message:
        `"${importBytesRaw}" is not a plain positive integer number of bytes; ` +
        'the default of 2147483648 (2 GiB) per window per hour applies.',
    });
  }

  // Network Proxy rewrite size bound (routes/tunnelHttpRewriteBody.ts). The
  // reader falls back to the default on a value that is not a plain positive
  // integer, clamps to the range, and treats anything but `refuse` as
  // passthrough; say so once at boot.
  const rewriteMaxRaw = (env.TUNNEL_REWRITE_MAX_BYTES ?? '').trim();
  if (rewriteMaxRaw !== '') {
    const parsed = /^\d+$/.test(rewriteMaxRaw) ? Number.parseInt(rewriteMaxRaw, 10) : 0;
    if (!(parsed > 0)) {
      warnings.push({
        key: 'TUNNEL_REWRITE_MAX_BYTES',
        message: `"${rewriteMaxRaw}" is not a plain positive integer number of bytes; the default of ${TUNNEL_REWRITE_MAX_BYTES_DEFAULT} applies.`,
      });
    } else if (parsed < TUNNEL_REWRITE_MAX_BYTES_MIN) {
      warnings.push({
        key: 'TUNNEL_REWRITE_MAX_BYTES',
        message: `${parsed} is below the minimum of ${TUNNEL_REWRITE_MAX_BYTES_MIN}; ${TUNNEL_REWRITE_MAX_BYTES_MIN} applies.`,
      });
    } else if (parsed > TUNNEL_REWRITE_MAX_BYTES_MAX) {
      warnings.push({
        key: 'TUNNEL_REWRITE_MAX_BYTES',
        message: `${parsed} is above the maximum of ${TUNNEL_REWRITE_MAX_BYTES_MAX} (the decoded body limit); ${TUNNEL_REWRITE_MAX_BYTES_MAX} applies.`,
      });
    }
  }
  const rewriteOversizeRaw = (env.TUNNEL_REWRITE_OVERSIZE ?? '').trim();
  if (rewriteOversizeRaw !== ''
    && !(TUNNEL_REWRITE_OVERSIZE_MODES as readonly string[]).includes(rewriteOversizeRaw.toLowerCase())) {
    warnings.push({
      key: 'TUNNEL_REWRITE_OVERSIZE',
      message: `"${rewriteOversizeRaw}" is not passthrough or refuse; passthrough applies (larger bodies are sent unrewritten).`,
    });
  }

  // PORTAL_DIRECTORY_DEPROVISION_ENFORCE (services/portalDirectory/mode.ts):
  // same parse as retentionEnforceFromEnv. An unrecognised value runs
  // report-only (D7: fail toward report); say so once at boot.
  const directoryEnforceRaw = (env.PORTAL_DIRECTORY_DEPROVISION_ENFORCE ?? '').trim().toLowerCase();
  if (directoryEnforceRaw !== '' && !['true', '1', 'false', '0'].includes(directoryEnforceRaw)) {
    warnings.push({
      key: 'PORTAL_DIRECTORY_DEPROVISION_ENFORCE',
      message:
        `"${env.PORTAL_DIRECTORY_DEPROVISION_ENFORCE}" is not true/1 or false/0; directory deprovisioning ` +
        'runs report-only (nothing is disabled).',
    });
  }

  // Retention jobs that ENFORCE by default. Each reads its flag through
  // retentionEnforceFromEnv(..., true): unset or empty enforces, false/0 opts
  // out, and any other value runs report-only (deletion cannot be undone, so an
  // ambiguous value fails toward counting). Say so once at boot.
  const retentionOnDefault: string[] = [];
  for (const key of RETENTION_ENFORCE_BY_DEFAULT_FLAGS) {
    const raw = (env[key] ?? '').trim();
    const value = raw.toLowerCase();
    if (value === '') {
      retentionOnDefault.push(key);
    } else if (!['true', '1', 'false', '0'].includes(value)) {
      warnings.push({
        key,
        message:
          `"${raw}" is not true/1 or false/0; this retention job runs report-only ` +
          '(it counts what it would delete and deletes nothing) although its default is to enforce.',
      });
    }
  }
  if (retentionOnDefault.length > 0) {
    warnings.push({
      key: 'RETENTION_ENFORCE_DEFAULTS',
      message:
        `${retentionOnDefault.join(', ')} not set: these retention jobs ENFORCE by default and delete rows past ` +
        'their retention window (operational telemetry only). Set <NAME>=false to keep that job report-only.',
    });
  }

  // The ticket import worker's knobs (services/ticketImport/importLimits.ts)
  // are plain positive integers; anything else falls back to its default.
  // The global lease cap is kept below the worker concurrency, so a slot is
  // always free to defer a refused slice: say so when the values given say
  // otherwise.
  for (const key of TICKET_IMPORT_LIMIT_ENV_VARS) {
    const raw = (env[key] ?? '').trim();
    if (raw !== '' && !(/^\d+$/.test(raw) && Number.parseInt(raw, 10) > 0)) {
      warnings.push({ key, message: `"${raw}" is not a plain positive integer; the default applies.` });
    }
  }
  const importWorkers = Number.parseInt((env.TICKET_IMPORT_WORKER_CONCURRENCY ?? '').trim() || '3', 10);
  const importGlobal = Number.parseInt((env.TICKET_IMPORT_GLOBAL_CONCURRENCY ?? '').trim() || '2', 10);
  if (Number.isFinite(importWorkers) && Number.isFinite(importGlobal) && importWorkers > 1 && importGlobal >= importWorkers) {
    warnings.push({
      key: 'TICKET_IMPORT_GLOBAL_CONCURRENCY',
      message: `${importGlobal} is not below TICKET_IMPORT_WORKER_CONCURRENCY (${importWorkers}); ${importWorkers - 1} applies.`,
    });
  }

  // Warn about optional secrets that look insecure
  const optionalSecrets = [
    'AGENT_ENROLLMENT_SECRET',
    'SESSION_SECRET',
    'TURN_SECRET',
    'METRICS_SCRAPE_TOKEN',
    'ENROLLMENT_KEY_PEPPER',
    'MFA_RECOVERY_CODE_PEPPER',
  ];

  for (const key of optionalSecrets) {
    const value = env[key];
    if (value && looksInsecure(value)) {
      warnings.push({
        key,
        message: `${key} appears to be set to an insecure default/placeholder. Consider generating a strong random value.`,
      });
    }
  }

  return warnings;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Validates environment variables on startup.
 *
 * - Returns a typed config object on success and stores it as a singleton.
 * - Logs warnings for non-fatal issues (e.g. optional vars with placeholder values).
 * - Throws with a formatted error listing all problems if validation fails.
 *
 * Retrieve the config later via `getConfig()`.
 */
export function validateConfig(): AppConfig {
  const env = process.env;

  // Collect and log warnings first (these don't prevent startup)
  const warnings = collectWarnings(env as Record<string, string | undefined>);
  for (const w of warnings) {
    console.warn(`[config] WARNING: ${w.key} — ${w.message}`);
  }

  // Validate required config
  // Every declared schema key is validated — the input is derived from the
  // schema itself (ENV_SCHEMA_KEYS), never from a second hand-maintained list.
  // See the ENV_SCHEMA_KEYS docblock for why: a key that reached the parser as
  // `undefined` had its rules silently skipped (issue #2896).
  const result = envSchema.safeParse(buildEnvParseInput(env));

  if (!result.success) {
    const issues = result.error.issues;
    const lines = issues.map(
      (issue) => `  - ${issue.path.join('.')}: ${issue.message}`
    );

    const message = [
      '',
      '╔══════════════════════════════════════════════════════════════╗',
      '║               CONFIGURATION VALIDATION FAILED              ║',
      '╠══════════════════════════════════════════════════════════════╣',
      '║ The API cannot start due to missing or invalid config.     ║',
      '║ Fix the issues below and restart.                          ║',
      '╚══════════════════════════════════════════════════════════════╝',
      '',
      `Found ${issues.length} configuration error(s):`,
      '',
      ...lines,
      '',
      'Hint: Copy .env.example to .env and update the values.',
      'Generate secrets with: openssl rand -base64 64',
      '',
    ].join('\n');

    throw new Error(message);
  }

  // The Graph-read descriptor stays out of AppConfig/public config. Parse it
  // lazily, but fail boot closed when the new-consent rollout is enabled.
  validateM365CustomerGraphReadRuntimeConfigAtBoot(env);

  // Same fail-closed contract for the Graph write-action executor descriptor
  // (customer-graph-actions): parsed lazily, but validated eagerly at boot
  // when the write-action tools rollout is enabled.
  validateM365CustomerGraphActionsRuntimeConfigAtBoot(env);

  // Same again for the communications-delegated descriptor (per-USER axis).
  // Deliberately NOT paired with an APP_ENCRYPTION_KEY_ID assertion: comms has
  // no reveal path and no API-side sealing — the token cache is the
  // executor's, wrapped under a KEK the API's identity cannot get (§3.2).
  validateM365CommunicationsRuntimeConfigAtBoot(env);

  // Portal Entra app (W4): read at call time on the portal sign-in paths, so
  // a malformed PORTAL_ENTRA_CALLBACK_BASE_URL / client id would otherwise
  // first throw on a customer's request. Throws only when the app is
  // configured (both id and secret set).
  getPortalEntraConfig(env);
  // Portal Google client (W7): the same boot check for its client id and base.
  getPortalGoogleConfig(env);

  // (The APP_ENCRYPTION_KEY_ID ↔ M365_GRAPH_ACTIONS_TOOLS_ENABLED pairing rule
  // used to live here as a post-parse throw reading `env` directly. It now runs
  // in the schema superRefine on declared keys — see #3374.)

  // #2987: advisory only — warn when TRUSTED_PROXY_CIDRS overlaps none of the
  // subnets this process is attached to (stale pinned proxy address). Never throws.
  // #13656 W5b: an API process that runs beside others (BREEZE_API_SLOTS) refuses
  // to start instead: every process of the set would attribute clients to the proxy.
  // A worker serves no client, so it keeps the advisory check.
  if (splitApiSlots(env.BREEZE_API_SLOTS).length > 0 && (env.BREEZE_ROLE ?? '').trim().toLowerCase() !== 'worker') {
    refuseOnTrustedProxyCidrFault(env);
  } else {
    warnOnTrustedProxyCidrMismatch(env);
  }

  _config = result.data;

  // #1412: surface an off-default AI route at boot so there is an audit trail
  // (and a self-hoster sees confirmation their backend is active). Reaching
  // here means the fail-closed gate already accepted it, i.e. self-host is
  // affirmatively declared. Log host only — never the auth token.
  const anthropicBaseUrl = _config.ANTHROPIC_BASE_URL?.trim();
  if (anthropicBaseUrl) {
    let host = '(unparseable)';
    try {
      host = new URL(anthropicBaseUrl).host;
    } catch {
      host = '(unparseable)';
    }
    console.warn(
      `[config] AI Agent routed to a custom Anthropic-compatible backend (ANTHROPIC_BASE_URL host=${host}). `
      + 'An unrecognized model id is billed at a conservative Opus-tier rate until it is '
      + 'priced on /admin/ai-models, not at actual backend cost.',
    );
  }

  return _config;
}
