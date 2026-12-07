import { sanitizePromptPartnerName } from '@breeze/shared/promptCatalog';

/** Staff replies and live presence share the name shown in the person's thread. */
export function assistStaffName(raw: string | null | undefined): string {
  return sanitizePromptPartnerName(raw ?? '') ?? 'Technician';
}
