import type { SoftwareRemovalTitleRefusal } from '@breeze/shared';
import { isProtectedSoftwareTitle } from '../softwareProtectedTitles';

/**
 * What the removal routes refuse for a title by its name alone, so the
 * inventory can offer those actions disabled with the reason (#14796):
 * `protected` (Remove and Keep removing) or `wildcard` (Keep removing only, a
 * name with `*`). The routes keep their own checks (`isProtectedSoftwareTitle`
 * and `keepRemovingTitleRefusal`); `titleRefusal.test.ts` holds the two together.
 */
export function removalTitleRefusal(name: string): SoftwareRemovalTitleRefusal | null {
  if (isProtectedSoftwareTitle(name)) return 'protected';
  return name.includes('*') ? 'wildcard' : null;
}
