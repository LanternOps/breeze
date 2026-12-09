/**
 * EMAIL_REPLY_TO (#3363): the Reply-To put on a platform-lane email whose call
 * site sets none. Without it a reply goes to the From address, and a sending
 * domain that accepts no mail turns every reply into a hard bounce.
 *
 * Kept free of imports so the boot validator (`config/validate.ts`) can share
 * the parser without loading the mail transports.
 */

export type EmailReplyToSetting =
  | { kind: 'unset' }
  | { kind: 'valid'; address: string }
  | { kind: 'invalid' };

// One bare addr-spec: no display name, no list, no whitespace. Deliberately
// strict, because a value this rejects is ignored rather than sent.
const SINGLE_ADDRESS = /^[^\s@,;<>()"]+@[^\s@,;<>()".]+(?:\.[^\s@,;<>()".]+)+$/;
const MAX_ADDRESS_LENGTH = 254;

export function parseEmailReplyTo(raw: string | undefined): EmailReplyToSetting {
  const value = (raw ?? '').trim();
  if (value.length === 0) return { kind: 'unset' };
  if (value.length > MAX_ADDRESS_LENGTH || !SINGLE_ADDRESS.test(value)) return { kind: 'invalid' };
  return { kind: 'valid', address: value };
}

/** The address to use, or undefined when unset or invalid. */
export function defaultEmailReplyTo(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const setting = parseEmailReplyTo(env.EMAIL_REPLY_TO);
  return setting.kind === 'valid' ? setting.address : undefined;
}
