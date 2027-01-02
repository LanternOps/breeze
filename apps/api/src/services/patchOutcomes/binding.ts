import { inArray } from 'drizzle-orm';
import { PATCH_PROVIDERS, providerPackageIdSchema, type PatchProvider } from '@breeze/shared';
import { patches } from '../../db/schema';
import { PG_UUID_REGEX } from '../../utils/uuid';
import type { PatchFinalizerExecutor } from '../patchJobFinalizer';
import { patchProviderKey, providerKeyString, type ProviderKey } from './providerKey';

/**
 * What a command's result may describe (#14129, plan W2a Task 3).
 *
 * The bound set is read from the server's own record of what it sent: the command's stored payload,
 * never the result. For `install_patches` that is `payload.patches[]` through `patchProviderKey`, plus
 * `payload.patchIds` looked up in `patches` (by its `external_id`, the catalog key, never a reported
 * field of that shared row). For `verify_packages` and `repair_package` it is the packages the payload
 * names. A result entry whose package is not in this set is not stored.
 */

/** The command types whose results carry install outcomes. */
export const PATCH_OUTCOME_COMMAND_TYPES = ['install_patches', 'verify_packages', 'repair_package'] as const;
export type PatchOutcomeCommandType = (typeof PATCH_OUTCOME_COMMAND_TYPES)[number];

export function isPatchOutcomeCommandType(type: string): type is PatchOutcomeCommandType {
  return (PATCH_OUTCOME_COMMAND_TYPES as readonly string[]).includes(type);
}

/** One package a command named, with the patch it came from when the command was an install. */
export type BoundRef = { key: ProviderKey; patchId: string | null };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function uuidOrNull(value: unknown): string | null {
  return typeof value === 'string' && PG_UUID_REGEX.test(value) ? value : null;
}

/** A `{ provider, packageId }` object as the verify and repair payloads carry it, or null. */
export function providerKeyFromObject(value: unknown): ProviderKey | null {
  const obj = asRecord(value);
  if (!obj) return null;
  const provider = obj.provider;
  if (typeof provider !== 'string' || !(PATCH_PROVIDERS as readonly string[]).includes(provider)) return null;
  const parsed = providerPackageIdSchema.safeParse(obj.packageId);
  return parsed.success ? { provider: provider as PatchProvider, packageId: parsed.data } : null;
}

/**
 * Every package the command named, in payload order, one entry per package (the first ref of a
 * package wins). Refs that are not verifiable third-party packages (a Microsoft KB) are left out.
 */
export async function boundRefsForCommand(
  command: { type: string; payload: unknown },
  executor: PatchFinalizerExecutor,
): Promise<BoundRef[]> {
  const payload = asRecord(command.payload);
  if (!payload) return [];
  const refs: BoundRef[] = [];
  const seen = new Set<string>();
  const add = (key: ProviderKey | null, patchId: string | null) => {
    if (!key) return;
    const k = providerKeyString(key);
    if (seen.has(k)) return;
    seen.add(k);
    refs.push({ key, patchId });
  };

  switch (command.type) {
    case 'install_patches': {
      const listed = new Set<string>();
      for (const item of Array.isArray(payload.patches) ? payload.patches : []) {
        const obj = asRecord(item);
        if (!obj) continue;
        const patchId = uuidOrNull(obj.id) ?? uuidOrNull(obj.patchId);
        if (patchId) listed.add(patchId);
        add(
          patchProviderKey({
            source: typeof obj.source === 'string' ? obj.source : '',
            externalId: typeof obj.externalId === 'string' ? obj.externalId : null,
          }),
          patchId,
        );
      }
      const byId = (Array.isArray(payload.patchIds) ? payload.patchIds : [])
        .map(uuidOrNull)
        .filter((id): id is string => id !== null && !listed.has(id));
      if (byId.length > 0) {
        const rows = await executor
          .select({ id: patches.id, source: patches.source, externalId: patches.externalId })
          .from(patches)
          .where(inArray(patches.id, [...new Set(byId)]));
        const found = new Map(rows.map((r) => [r.id, r]));
        for (const id of byId) {
          const row = found.get(id);
          if (row) add(patchProviderKey({ source: row.source, externalId: row.externalId }), row.id);
        }
      }
      break;
    }
    case 'verify_packages':
      for (const item of Array.isArray(payload.packages) ? payload.packages : []) add(providerKeyFromObject(item), null);
      break;
    case 'repair_package':
      add(providerKeyFromObject(payload), null);
      break;
    default:
      break;
  }
  return refs;
}

/** The bound set as `providerKeyString` values. */
export async function boundPackagesForCommand(
  command: { type: string; payload: unknown },
  executor: PatchFinalizerExecutor,
): Promise<Set<string>> {
  const refs = await boundRefsForCommand(command, executor);
  return new Set(refs.map((r) => providerKeyString(r.key)));
}
