import { promptIdentitySupportSchema } from '@breeze/shared/promptCatalog';

function firstNonBlank(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

/** Company contact is a device-only fallback. Portal contact requires an explicit support field. */
export function resolvePartnerSupportContact(settings: unknown, audience: 'portal' | 'device'): { phone: string | null; email: string | null } {
  const contact = (settings && typeof settings === 'object' ? (settings as { contact?: unknown }).contact : null);
  const c = (contact && typeof contact === 'object' ? contact : {}) as Record<string, unknown>;
  const phone = promptIdentitySupportSchema.shape.phone.safeParse(firstNonBlank(c.supportPhone, audience === 'device' ? c.phone : null));
  const email = promptIdentitySupportSchema.shape.email.safeParse(firstNonBlank(c.supportEmail, audience === 'device' ? c.email : null));
  return {
    phone: phone.success ? phone.data ?? null : null,
    email: email.success ? email.data ?? null : null,
  };
}
