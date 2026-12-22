/**
 * Install-method request schemas and package-id validation, shared by
 * routes/softwareInstallMethods.ts and the `manage_software_catalog` AI tool
 * (full-control W12, #6782). Moved verbatim from the route.
 */
import { z } from 'zod';

// A winget package identifier such as "Mozilla.Firefox" or
// "Notepad++.Notepad++": a letter or digit, then letters, digits, ".", "_", "+"
// or "-". winget itself allows more (its manifest rule is a deny-list that
// admits "&", ";", "'" and others); only "+" was added (#14566) so the id stays
// inert anywhere it is used. The single API rule for winget ids: the device
// software-action body and the `manage_device_software` tool import it.
// Mirrors kept in step (wingetPackageId.contract.test.ts checks them): the
// agent's validWingetPkgID (agent/internal/patching/winget_parse.go) and the
// web's WINGET_PACKAGE_ID_RE (apps/web/src/lib/packageIdValidation.ts).
// services/aiPatchTestRunner.ts is narrower on purpose.
export const WINGET_PACKAGE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/;
export const BREW_PACKAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9+._/@-]{0,255}$/;

export function validatePackageIdForKind(kind: string, packageId: string): string | null {
  if (packageId.length > 256) return 'packageId exceeds 256 characters';
  if (kind === 'winget') {
    return WINGET_PACKAGE_ID_RE.test(packageId) ? null : 'Invalid winget package ID';
  }
  if (
    !BREW_PACKAGE_NAME_RE.test(packageId) ||
    packageId.startsWith('-') || packageId.startsWith('/') || packageId.includes('..')
  ) {
    return 'Invalid Homebrew package name';
  }
  return null;
}

export const installMethodBodySchema = z.object({
  platform: z.enum(['windows', 'macos']),
  kind: z.enum(['winget', 'homebrew_cask', 'homebrew_formula']),
  packageId: z.string().min(1).max(256),
  enabled: z.boolean().optional(),
}).superRefine((data, ctx) => {
  const platformOk =
    (data.kind === 'winget' && data.platform === 'windows') ||
    (data.kind !== 'winget' && data.platform === 'macos');
  if (!platformOk) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['kind'], message: 'kind does not match platform' });
  }
  const err = validatePackageIdForKind(data.kind, data.packageId);
  if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['packageId'], message: err });
});

export const installMethodPatchSchema = z.object({
  packageId: z.string().min(1).max(256).optional(),
  enabled: z.boolean().optional(),
}).refine(
  (data) => data.packageId !== undefined || data.enabled !== undefined,
  { message: 'At least one of packageId or enabled must be provided' },
);

export const importPackageSchema = z.object({
  name: z.string().min(1).max(200),
  vendor: z.string().max(200).optional(),
  category: z.string().max(100).optional(),
  description: z.string().max(2000).optional(),
  homepageUrl: z.string().url().optional(),
  iconUrl: z.string().url().optional(),
  orgId: z.string().guid().optional(),
  // Ownership axis (#2135, #12675): same rule as createCatalogSchema. 'partner'
  // creates a package shared by every org under the caller's partner (org_id
  // NULL). Create-only.
  ownerScope: z.enum(['organization', 'partner']).optional(),
  methods: z.array(
    z.object({
      platform: z.enum(['windows', 'macos']),
      kind: z.enum(['winget', 'homebrew_cask', 'homebrew_formula']),
      packageId: z.string().min(1).max(256),
    })
  ).min(1).max(4),
}).superRefine((data, ctx) => {
  const seen = new Set<string>();
  data.methods.forEach((m, i) => {
    const key = `${m.platform}:${m.kind}`;
    if (seen.has(key)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['methods', i], message: 'Duplicate platform+kind' });
    }
    seen.add(key);
    const platformOk = (m.kind === 'winget') === (m.platform === 'windows');
    if (!platformOk) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['methods', i, 'kind'], message: 'kind does not match platform' });
    const err = validatePackageIdForKind(m.kind, m.packageId);
    if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['methods', i, 'packageId'], message: err });
  });
});
