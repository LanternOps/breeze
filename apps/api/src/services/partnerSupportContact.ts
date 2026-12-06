import { promptIdentitySupportSchema } from '@breeze/shared/promptCatalog';

function firstNonBlank(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

/**
 * The partner's support contact for a device: `contact.supportPhone` else
 * `contact.phone`, `contact.supportEmail` else `contact.email`, trimmed. A
 * blank value is null. A value over its limit (50 / 255) or an email that is
 * not an email is null too: it is never truncated or repaired.
 */
export function resolvePartnerSupportContact(settings: unknown): { phone: string | null; email: string | null } {
  const contact = (settings && typeof settings === 'object' ? (settings as { contact?: unknown }).contact : null);
  const c = (contact && typeof contact === 'object' ? contact : {}) as Record<string, unknown>;
  const phone = promptIdentitySupportSchema.shape.phone.safeParse(firstNonBlank(c.supportPhone, c.phone));
  const email = promptIdentitySupportSchema.shape.email.safeParse(firstNonBlank(c.supportEmail, c.email));
  return {
    phone: phone.success ? phone.data ?? null : null,
    email: email.success ? email.data ?? null : null,
  };
}
