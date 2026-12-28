/** The most devices the score, its trend and the recommendations are worked out from (`/security/dashboard`). */
export const POSTURE_DEVICES_MAX = 2000;

/** The page of each part of the score. Open ports, old systems and the mixed vulnerability part have none of their own. */
const PART_PAGES: Record<string, string> = {
  antivirus: '/security/antivirus',
  av_health: '/security/antivirus',
  firewall: '/security/firewall',
  encryption: '/security/encryption',
  password_policy: '/security/password-policy',
  admin_accounts: '/security/admin-audit',
  admin_exposure: '/security/admin-audit',
  patch_compliance: '/patches',
};

export const securityPartPage = (category: string): string | undefined => (Object.hasOwn(PART_PAGES, category) ? PART_PAGES[category] : undefined);
