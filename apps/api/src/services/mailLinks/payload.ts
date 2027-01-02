/**
 * What a `mail_links` row keeps encrypted, and the digests it is found by.
 *
 * The payload is encrypted with the application key and names its own purpose
 * and row. Both are compared when it is opened, so a payload that was edited,
 * moved to another row, or written for another purpose does not open, whatever
 * ciphertext format the key configuration gives. Once a token exists it also names
 * that token and the end of its life, so changing either in the table gains nothing.
 */
import { createHash, createHmac } from 'node:crypto';
import type { MailLinkPurpose } from '../../db/schema/mailLinks';
import { columnAad, type EncryptedColumnSpec } from '../encryptedColumnTransform';
import { decryptSecret, encryptSecret, getSecretDerivedKeyMaterials, isEncryptedSecret } from '../secretCrypto';

export const MAIL_LINK_PAYLOAD_COLUMN = {
  table: 'mail_links',
  column: 'payload',
  kind: 'text',
  aadBinding: 'row',
  description: 'what a mailed link proves and what its mail needs (sign-up data included), bound to the row id; cleared on use, end or expiry',
} satisfies EncryptedColumnSpec;

const ADDRESS_DIGEST_DOMAIN = 'mail-link-address:v1';

type Fields = Record<string, unknown>;

/**
 * Longest stored payload, the bound a pending sign-up had in Redis. Visitors who
 * are not signed in decide what is in it. The same figure is a CHECK on the column.
 */
export const MAX_MAIL_LINK_PAYLOAD_LENGTH = 65_536;

export interface MailLinkPayload {
  /** What the link proves once it is used. Null until a token exists. */
  claims: Fields | null;
  /** What the sender needs to write the mail. */
  mail: Fields;
  /** The token the claims were stored for, and until when it works. */
  link: { tokenHash: string; expiresAt: Date } | null;
}

/** The stored form of a token. The token itself is never written anywhere. */
export function hashMailLinkToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function normalizeMailAddress(address: string): string {
  return address.trim().toLowerCase();
}

const digestWith = (key: Buffer, address: string) =>
  createHmac('sha256', key).update(normalizeMailAddress(address)).digest('hex');

/** The digest a new row is stored under. */
export function mailAddressDigest(address: string): string {
  return digestWith(getSecretDerivedKeyMaterials(ADDRESS_DIGEST_DOMAIN).active.key, address);
}

/** Every digest a row for this address may be stored under: one per key still in the keyring. */
export function mailAddressDigests(address: string): string[] {
  return [...new Set(getSecretDerivedKeyMaterials(ADDRESS_DIGEST_DOMAIN).retained.map(({ key }) => digestWith(key, address)))];
}

const isFields = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);

export function sealMailLinkPayload(purpose: MailLinkPurpose, id: string, payload: MailLinkPayload): string {
  const sealed = encryptSecret(
    JSON.stringify({
      p: purpose, id, c: payload.claims, m: payload.mail, t: payload.link?.tokenHash ?? null, x: payload.link?.expiresAt.getTime() ?? null,
    }),
    { aad: columnAad(MAIL_LINK_PAYLOAD_COLUMN, id) },
  );
  if (!sealed || !isEncryptedSecret(sealed)) throw new Error('[mail-links] could not encrypt a payload');
  if (sealed.length > MAX_MAIL_LINK_PAYLOAD_LENGTH) throw new Error('[mail-links] a request is larger than allowed');
  return sealed;
}

/** Null for anything this module did not write for exactly this row and purpose. */
export function openMailLinkPayload(purpose: MailLinkPurpose, id: string, sealed: string | null): MailLinkPayload | null {
  if (!sealed || !isEncryptedSecret(sealed)) return null;
  let body: unknown;
  try {
    body = JSON.parse(decryptSecret(sealed, { aad: columnAad(MAIL_LINK_PAYLOAD_COLUMN, id), strict: true }) ?? '');
  } catch {
    return null;
  }
  if (!isFields(body) || body.p !== purpose || body.id !== id || !isFields(body.m)) return null;
  if (body.c !== null && !isFields(body.c)) return null;
  const link = typeof body.t === 'string' && typeof body.x === 'number' ? { tokenHash: body.t, expiresAt: new Date(body.x) } : null;
  return { claims: body.c as Fields | null, mail: body.m, link };
}
