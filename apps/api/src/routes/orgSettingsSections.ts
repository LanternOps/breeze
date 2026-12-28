import type { Hono, MiddlewareHandler } from 'hono';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { ERROR_CODES } from '@breeze/shared';
import { zValidator } from '../lib/validation';
import { db } from '../db';
import { organizations } from '../db/schema';
import { requireMfa, requireScope, type AuthContext } from '../middleware/auth';
import { writeRouteAudit } from '../services/auditEvents';
import { invalidateAgentOrgSettingsCaches } from '../services/agentOrgSettingsCache';
import { partnerGroupTargetRefusal } from '../services/deviceGroupOwnership';
import { encryptColumnValueForWrite } from '../services/encryptedColumnRegistry';
import { countMfaPolicyLockouts, lockMfaPolicySettings, mfaPolicyLockoutResponse } from '../services/mfaPolicyActivation';
import { isOrgSettingsSection, isSettingsRecord, mergeSettingsPatch, type SettingsRecord } from '../services/orgSettingsSections';
import {
  callerOrgWriteScope,
  foldAllowedMfaMethodsAlias,
  orgSettingsWriteRefusal,
  partnerEnrollmentGroupIds,
  resolveIncomingSettingsSecrets,
} from '../services/orgSettingsWrite';
import { withMaskedSettings } from '../services/settingsSecretMasking';
import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';

/**
 * PATCH /orgs/organizations/:id/settings/:section — the save of one card of the
 * organization settings page. The body names only the fields that change
 * (`null` removes one); the merge runs here, on the stored section, with the
 * row locked, so two saves at the same moment keep both. Access, validation,
 * partner locks and secret handling are those of the organization PATCH.
 */
export function registerOrgSettingsSectionRoutes(orgRoutes: Hono, requireWrite: MiddlewareHandler) {
  orgRoutes.patch(
    '/organizations/:id/settings/:section',
    requireScope('partner', 'system'),
    requireWrite,
    requireMfa(),
    zValidator('json', z.record(z.string(), z.unknown())),
    async (c) => {
      const auth = c.get('auth') as AuthContext;
      const id = c.req.param('id')!;
      const section = c.req.param('section')!;
      const body: SettingsRecord = c.req.valid('json');

      const notFound = () => c.json({ error: 'Organization not found', code: ERROR_CODES.NOT_FOUND }, 404);
      if (auth.scope === 'partner' && !auth.canAccessOrg(id)) return notFound();
      if (!isOrgSettingsSection(section)) {
        return c.json({ error: `Unknown settings section "${section}"`, code: 'UNKNOWN_SETTINGS_SECTION' }, 400);
      }
      if (Object.keys(body).length === 0) {
        return c.json({ error: 'No updates provided', code: ERROR_CODES.NO_UPDATES_PROVIDED }, 400);
      }
      const managedRefusal = await managedOrgRefusal(id);
      if (managedRefusal) return c.json(managedRefusal, 409);

      // The advisory lock comes first, as in every other settings write; the row
      // lock also holds off the writers that do not take it. Both last until
      // the request's transaction ends.
      await lockMfaPolicySettings({ kind: 'organization', id });
      const writable = and(eq(organizations.id, id), isNull(organizations.deletedAt), callerOrgWriteScope(auth));
      const [org] = await db
        .select({ settings: organizations.settings })
        .from(organizations)
        .where(writable)
        .limit(1)
        .for('no key update');
      if (!org) return notFound();
      const stored: SettingsRecord = isSettingsRecord(org.settings) ? org.settings : {};

      // Folded before anything reads the field names, so a field is checked
      // under the name it is stored by.
      const incoming = foldAllowedMfaMethodsAlias({ [section]: { ...body } }) as Record<string, SettingsRecord>;
      // Masked markers next: they name stored values, and `null` still removes.
      const resolved = resolveIncomingSettingsSecrets(incoming, stored);
      if (!resolved.ok) return c.json({ error: resolved.error }, 400);
      const patch = (resolved.settings as Record<string, SettingsRecord>)[section]!;
      const merged = mergeSettingsPatch(stored[section], patch);

      // Checked as they will be stored, and only the fields this save names: a
      // stored value next to them never holds it up.
      const submitted = Object.fromEntries(
        Object.keys(incoming[section]!).flatMap((field) => (merged && Object.hasOwn(merged, field) ? [[field, merged[field]]] : [])),
      );
      const partnerGroupIds = await partnerEnrollmentGroupIds({ [section]: submitted });
      if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);
      const refusal = await orgSettingsWriteRefusal(id, { [section]: submitted });
      if (refusal) return c.json(refusal, 400);

      const { [section]: _replaced, ...others } = stored;
      const next = foldAllowedMfaMethodsAlias(merged ? { ...others, [section]: merged } : others);
      const lockedOut = await countMfaPolicyLockouts({ kind: 'organization', id }, next);
      if (lockedOut) return c.json(mfaPolicyLockoutResponse(lockedOut), 409);

      const [organization] = await db
        .update(organizations)
        .set({ settings: encryptColumnValueForWrite('organizations', 'settings', next), updatedAt: new Date() })
        .where(writable)
        .returning();
      if (!organization) return notFound();

      // The agent update policy reaches the heartbeats from a per-org cache (#8053).
      invalidateAgentOrgSettingsCaches(organization.id);
      writeRouteAudit(c, {
        orgId: organization.id,
        action: 'organization.update',
        resourceType: 'organization',
        resourceId: organization.id,
        resourceName: organization.name,
        details: { changedFields: ['settings'], settingsSection: section, settingsFields: Object.keys(body) },
      });
      return c.json(withMaskedSettings(organization));
    },
  );
}
