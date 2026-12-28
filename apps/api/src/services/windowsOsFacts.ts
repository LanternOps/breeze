import { and, eq, inArray, sql } from 'drizzle-orm';

import { db } from '../db';
import { osVulnerabilities } from '../db/schema';
import type { MsrcRecord } from './msrcClient';
import {
  parseMsrcWindowsProduct,
  windowsOsLine,
  windowsUpdateKind,
  type WindowsUpdateKind,
} from './windowsApplicability';

/**
 * Raise when a change here or in windowsApplicability.ts must be applied to
 * months that were already read. The MSRC sync stores it with the revision of
 * each month and reads a month again when it differs.
 */
export const WINDOWS_OS_FACTS_VERSION = 1;

export interface WindowsOsFact {
  cveId: string;
  osLine: string;
  fixedVersion: string;
  updateKind: WindowsUpdateKind;
  kbArticle: string | null;
  supersedesKb: string | null;
  productName: string;
}

/** Longest value the kb columns hold. */
const KB_MAX_LENGTH = 24;

/** MSRC writes the bare number. Anything else is not a KB article (a release note link). */
function kb(value: string | null): string | null {
  const match = /^(?:KB)?(\d+)$/i.exec(value?.trim() ?? '');
  return match && match[1]!.length + 2 <= KB_MAX_LENGTH ? `KB${match[1]}` : null;
}

/**
 * The facts about Windows itself in one MSRC document, one per CVE, line and build.
 * A build of Windows with an unknown `SubType` gives no fact and is logged.
 */
export function windowsOsFacts(records: readonly MsrcRecord[]): WindowsOsFact[] {
  const facts = new Map<string, WindowsOsFact>();
  const unknownSubTypes = new Map<string, number>();
  for (const record of records) {
    if (!record.fixedBuild) continue;
    const fixedVersion = record.fixedBuild.trim();
    const key = parseMsrcWindowsProduct(record.productName, fixedVersion);
    if (!key) continue;
    const updateKind = windowsUpdateKind(record.updateSubType);
    if (updateKind === 'ignored') continue;
    if (updateKind === 'unknown') {
      const subType = record.updateSubType ?? '(none)';
      unknownSubTypes.set(subType, (unknownSubTypes.get(subType) ?? 0) + 1);
      continue;
    }

    const osLine = windowsOsLine(key);
    const id = `${record.cveId}|${osLine}|${fixedVersion}`;
    const known = facts.get(id);
    // Same build listed under two kinds: the cumulative one says more.
    if (known && (known.updateKind === 'cumulative' || updateKind === 'standalone')) continue;
    facts.set(id, {
      cveId: record.cveId,
      osLine,
      fixedVersion,
      updateKind,
      kbArticle: kb(record.kbArticle),
      supersedesKb: kb(record.supersedes),
      productName: record.productName.trim(),
    });
  }
  if (unknownSubTypes.size > 0) {
    console.warn('[windowsOsFacts] Windows builds left out, unknown MSRC SubType:', Object.fromEntries(unknownSubTypes));
  }
  return [...facts.values()];
}

const DELETE_BATCH = 5_000;
const INSERT_BATCH = 1_000;

/**
 * Makes the stored Windows facts of these CVEs equal to `facts`: a corrected
 * build replaces the old one, and a withdrawn one goes away. Rows that did not
 * change are left alone. Runs in the caller's transaction, under system context.
 *
 * `vulnerabilityIds` must hold only CVEs whose newest document is the one that
 * `facts` were read from. One that has no fact there loses its rows.
 */
export async function replaceWindowsOsFacts(
  vulnerabilityIds: ReadonlyMap<string, string>,
  facts: readonly WindowsOsFact[],
): Promise<number> {
  const wanted = new Map<string, typeof osVulnerabilities.$inferInsert>();
  for (const fact of facts) {
    const vulnerabilityId = vulnerabilityIds.get(fact.cveId);
    if (!vulnerabilityId) continue;
    const row = {
      platform: 'windows',
      component: 'os',
      osLine: fact.osLine,
      fixedVersion: fact.fixedVersion,
      vulnerabilityId,
      updateKind: fact.updateKind,
      kbArticle: fact.kbArticle,
      supersedesKb: fact.supersedesKb,
      productName: fact.productName,
    };
    wanted.set(contentKey(row), row);
  }

  const ids = [...new Set(vulnerabilityIds.values())];
  const stale: string[] = [];
  for (let offset = 0; offset < ids.length; offset += DELETE_BATCH) {
    const stored = await db
      .select()
      .from(osVulnerabilities)
      .where(and(
        eq(osVulnerabilities.platform, 'windows'),
        eq(osVulnerabilities.component, 'os'),
        inArray(osVulnerabilities.vulnerabilityId, ids.slice(offset, offset + DELETE_BATCH)),
      ));
    for (const row of stored) {
      if (!wanted.delete(contentKey(row))) stale.push(row.id);
    }
  }
  for (let offset = 0; offset < stale.length; offset += DELETE_BATCH) {
    await db.delete(osVulnerabilities).where(inArray(osVulnerabilities.id, stale.slice(offset, offset + DELETE_BATCH)));
  }

  const missing = [...wanted.values()];
  let inserted = 0;
  for (let offset = 0; offset < missing.length; offset += INSERT_BATCH) {
    const rows = await db
      .insert(osVulnerabilities)
      .values(missing.slice(offset, offset + INSERT_BATCH))
      .onConflictDoNothing({
        target: [
          osVulnerabilities.vulnerabilityId,
          osVulnerabilities.osLine,
          osVulnerabilities.component,
          osVulnerabilities.fixedVersion,
        ],
        where: sql`platform = 'windows'`,
      })
      .returning({ id: osVulnerabilities.id });
    inserted += rows.length;
  }
  return inserted;
}

function contentKey(row: typeof osVulnerabilities.$inferInsert): string {
  return JSON.stringify([
    row.vulnerabilityId, row.osLine, row.fixedVersion,
    row.updateKind ?? null, row.kbArticle ?? null, row.supersedesKb ?? null, row.productName ?? null,
  ]);
}
