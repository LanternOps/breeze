/**
 * Links as the version before `mail_links` wrote them to Redis, for the tests
 * that prove they still work (services/mailLinks/redisLinks.ts). Copied from that
 * version's writers; delete together with the readers.
 */
import { createHash } from 'node:crypto';
import { encryptSecret } from '../services/secretCrypto';
import { sealServerSealedGrant, type ServerSealedGrantPurpose } from '../services/serverSealedGrant';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export interface PreviousVersionEntry {
  key: string;
  value: string;
  ttlSeconds: number;
}

const sealed = (purpose: ServerSealedGrantPurpose, key: string, claims: Record<string, unknown>, ttlSeconds: number): PreviousVersionEntry => ({
  key, ttlSeconds, value: sealServerSealedGrant(purpose, key, claims, { ttlSeconds }),
});

export const previousPasswordReset = (token: string, claims: { userId: string; passwordResetEpoch: number; email: string }): PreviousVersionEntry[] =>
  [sealed('password-reset', `reset:sealed:${sha256(token)}`, claims, 3600)];

export const previousStaffInvite = (token: string, userId: string): PreviousVersionEntry[] => [
  sealed('staff-invite', `invite:sealed:${sha256(token)}`, { userId }, 604_800),
  { key: `invite-user:${userId}`, value: `sealed:${sha256(token)}`, ttlSeconds: 604_800 },
];

export const previousPortalLink = (
  purpose: 'invite' | 'reset',
  token: string,
  claims: { portalUserId: string; orgId: string; email: string; authEpoch: number },
): PreviousVersionEntry[] => [sealed(
  purpose === 'reset' ? 'portal-password-reset' : 'portal-invite',
  `portal:${purpose}:sealed:${sha256(token)}`,
  { v: 2, purpose, ...claims },
  purpose === 'reset' ? 3600 : 604_800,
)];

export const previousAccessRequest = (
  token: string,
  claims: { orgId: string; email: string; name: string; domain: string; policyFingerprint: string },
): PreviousVersionEntry[] => [sealed('portal-self-register', `portal:self-register:sealed:${sha256(token)}`, { v: 2, purpose: 'self_register', ...claims }, 1800)];

export function previousSignup(token: string, record: { email: string } & Record<string, unknown>): PreviousVersionEntry[] {
  const purpose = 'pending-registration';
  const key = `pending-reg:${sha256(token)}`;
  const body = encryptSecret(
    JSON.stringify({ p: purpose, k: key, r: { createdAt: Date.now(), ...record, rawToken: token } }),
    { aad: `server-sealed-grant:${purpose}\0${key}` },
  );
  return [
    sealed(purpose, key, { body }, 3600),
    { key: `pending-reg-email:${sha256(record.email.toLowerCase().trim())}`, value: sha256(token), ttlSeconds: 3600 },
  ];
}
