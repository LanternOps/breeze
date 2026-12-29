/**
 * The record of an operator's request to push one invoice to the accounting
 * system, carried in the queued job.
 *
 * In manual push mode the sync worker pushes an invoice only when a person
 * asked for it (the bulk push route). The route records that request in the
 * job as a server-keyed digest over the invoice, the partner, the connection,
 * the company the connection points at and the requesting user. The key is
 * derived for this purpose alone from the API's encryption keyring
 * (`getSecretDerivedKeyMaterials`), which the queue never holds, so a job
 * written by anything other than the route, or a digest copied onto another
 * invoice, partner, connection or user, does not verify.
 *
 * The company. A same-provider reconnect to another company updates the
 * partner's connection row in place and keeps its id, so the id alone does not
 * say where a push lands. The digest therefore also covers the provider, the
 * environment and the realm fingerprint the route read from the live row; the
 * worker re-computes them from the live row at run time. A request recorded
 * before a reconnect to another company, environment or provider no longer
 * verifies. Only the digest is carried in the job: no realm, fingerprint or
 * other company value is written to the job or to a log.
 *
 * Key rotation. Verification tries every retained digest key. The realm
 * fingerprint is compared like the pre-write re-read compares it
 * (`assertConnectionStillLive`): the live row's fingerprint first; when that
 * does not verify (the row was re-fingerprinted under a newer key, or has no
 * fingerprint yet), the fingerprint of the live row's decrypted realm under
 * every retained key generation.
 *
 * Format. Digests carry a `v2.` prefix. A digest without it was recorded by an
 * earlier version that did not cover the company; it is refused, and named as
 * such so the worker can say why.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getSecretDerivedKeyMaterials, hmacFingerprint, hmacFingerprintsUnderRetainedKeys } from '../secretCrypto';
import {
  resolveActiveConnection,
  resolveActiveConnectionDestination,
  type DbExecutor,
} from './accountingConnectionService';

export interface OperatorPushRequest {
  invoiceId: string;
  partnerId: string;
  connectionId: string;
  requestedByUserId: string;
}

/** Where the push lands: provider, environment and company (the realm fingerprint). */
export interface OperatorPushDestination {
  provider: string;
  environment: string;
  company: string;
}

/** The live connection row as the worker holds it at run time. */
export interface LiveOperatorPushDestination {
  provider: string;
  environment: string;
  realmId: string | null;
  realmIdFingerprint: string | null;
}

export type OperatorPushRequestCheck = 'verified' | 'earlier_format' | 'not_verified';

const KEY_DOMAIN = 'accounting-operator-push-request:v2';
const MAC_DOMAIN = 'accounting-operator-push-request:v2\0';
const SEAL_PREFIX = 'v2.';
const SEAL_PATTERN = /^v2\.[A-Za-z0-9_-]{43}$/;
const EARLIER_SEAL_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** In this order: invoice, partner, connection, provider, environment, company, user. */
function fields(r: Partial<OperatorPushRequest>, d: Partial<OperatorPushDestination>): unknown[] {
  return [r.invoiceId, r.partnerId, r.connectionId, d.provider, d.environment, d.company, r.requestedByUserId];
}

/** Each field non-empty and free of the separator, so no two field lists give the same input. */
function usable(values: unknown[]): values is string[] {
  return values.every((v) => typeof v === 'string' && v.length > 0 && !v.includes('\0'));
}

function mac(key: Buffer, values: string[]): Buffer {
  return createHmac('sha256', key).update(`${MAC_DOMAIN}${values.join('\0')}`).digest();
}

/** The digest the operator route adds to the job. */
export function sealOperatorPushRequest(r: OperatorPushRequest, destination: OperatorPushDestination): string {
  const values = fields(r, destination);
  if (!usable(values)) {
    throw new Error('An operator push request needs its invoice, partner, connection, destination and user');
  }
  return `${SEAL_PREFIX}${mac(getSecretDerivedKeyMaterials(KEY_DOMAIN).active.key, values).toString('base64url')}`;
}

/**
 * Whether `seal` is the route's digest over exactly this request, made for the
 * company `live` (the connection row read at run time) points at.
 */
export function checkOperatorPushRequest(
  r: Partial<OperatorPushRequest>,
  live: LiveOperatorPushDestination,
  seal: unknown,
): OperatorPushRequestCheck {
  if (typeof seal !== 'string') return 'not_verified';
  if (EARLIER_SEAL_PATTERN.test(seal)) return 'earlier_format';
  if (!SEAL_PATTERN.test(seal)) return 'not_verified';
  const supplied = Buffer.from(seal.slice(SEAL_PREFIX.length), 'base64url');
  const keys = getSecretDerivedKeyMaterials(KEY_DOMAIN).retained;
  const verifiesFor = (company: string): boolean => {
    const values = fields(r, { provider: live.provider, environment: live.environment, company });
    return usable(values) && keys.some(({ key }) => timingSafeEqual(supplied, mac(key, values)));
  };

  const stored = live.realmIdFingerprint;
  if (stored && verifiesFor(stored)) return 'verified';
  if (!live.realmId) return 'not_verified';
  return hmacFingerprintsUnderRetainedKeys(live.realmId).some((fp) => fp !== stored && verifiesFor(fp))
    ? 'verified'
    : 'not_verified';
}

/**
 * The destination the bulk push route records, read from the partner's live
 * connection row: its fingerprint as stored, or, for a row not yet
 * fingerprinted, the fingerprint of its decrypted realm. Null when the row is
 * gone or names no company.
 */
export async function readOperatorPushDestination(
  dbc: DbExecutor,
  partnerId: string,
): Promise<(OperatorPushDestination & { connectionId: string }) | null> {
  const row = await resolveActiveConnectionDestination(dbc, partnerId);
  if (!row) return null;
  let company = row.realmIdFingerprint;
  if (!company) {
    const full = await resolveActiveConnection(dbc, partnerId);
    if (!full || full.id !== row.id || !full.realmId) return null;
    company = hmacFingerprint(full.realmId);
  }
  return { connectionId: row.id, provider: row.provider, environment: row.environment, company };
}
