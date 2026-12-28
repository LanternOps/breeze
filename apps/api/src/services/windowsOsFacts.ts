import { and, eq, inArray, sql } from 'drizzle-orm';

import { db } from '../db';
import { osVulnerabilities } from '../db/schema';
import { UNRESOLVED_PRODUCT, type MsrcRecord } from './msrcClient';
import {
  isUnreadWindowsProduct,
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
 * A build that cannot be read gives no fact and is logged: an unknown `SubType`, a
 * product without a name, or a new spelling of a Windows name or build. Its CVE is
 * in `incompleteCveIds`, because the missing fact does not mean a withdrawn fix.
 */
export function windowsOsFacts(records: readonly MsrcRecord[]): {
  facts: WindowsOsFact[];
  incompleteCveIds: ReadonlySet<string>;
} {
  const facts = new Map<string, WindowsOsFact>();
  const incompleteCveIds = new Set<string>();
  const unknownSubTypes = new Map<string, number>();
  const unknownProducts = new Map<string, number>();
  const count = (map: Map<string, number>, value: string) => map.set(value, (map.get(value) ?? 0) + 1);
  for (const record of records) {
    if (!record.fixedBuild) continue;
    const fixedVersion = record.fixedBuild.trim();
    const updateKind = windowsUpdateKind(record.updateSubType);
    if (updateKind === 'ignored') continue;
    const key = parseMsrcWindowsProduct(record.productName, fixedVersion);
    if (!key) {
      if (record.productName.startsWith(UNRESOLVED_PRODUCT) || isUnreadWindowsProduct(record.productName, fixedVersion)) {
        count(unknownProducts, `${record.productName.trim()} ${fixedVersion}`);
        incompleteCveIds.add(record.cveId);
      }
      continue;
    }
    if (updateKind === 'unknown') {
      count(unknownSubTypes, record.updateSubType ?? '(none)');
      incompleteCveIds.add(record.cveId);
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
  if (unknownProducts.size > 0) {
    console.warn('[windowsOsFacts] Builds left out, product not recognised:', Object.fromEntries(unknownProducts));
  }
  return { facts: [...facts.values()], incompleteCveIds };
}

const DELETE_BATCH = 5_000;
const INSERT_BATCH = 1_000;

/**
 * Makes the stored Windows facts of these CVEs equal to `facts`: a corrected
 * build replaces the old one, and a withdrawn one goes away. Rows that did not
 * change are left alone. Runs in the caller's transaction, under system context.
 *
 * `vulnerabilityIds` must hold only CVEs whose newest document is the one that
 * `facts` were read from. One that has no fact there loses its rows, unless it is
 * in `incompleteCveIds`: such a CVE keeps every row that no fact replaces.
 */
export async function replaceWindowsOsFacts(
  vulnerabilityIds: ReadonlyMap<string, string>,
  facts: readonly WindowsOsFact[],
  incompleteCveIds: ReadonlySet<string>,
): Promise<number> {
  const incompleteIds = new Set([...incompleteCveIds].map((cveId) => vulnerabilityIds.get(cveId)));
  const replaced = new Set<string>();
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
    replaced.add(buildKey(row));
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
      if (wanted.delete(contentKey(row))) continue;
      if (incompleteIds.has(row.vulnerabilityId) && !replaced.has(buildKey(row))) continue;
      stale.push(row.id);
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

/** What the unique index holds one row for. */
function buildKey(row: typeof osVulnerabilities.$inferInsert): string {
  return JSON.stringify([row.vulnerabilityId, row.osLine, row.fixedVersion]);
}

function contentKey(row: typeof osVulnerabilities.$inferInsert): string {
  return JSON.stringify([
    row.vulnerabilityId, row.osLine, row.fixedVersion,
    row.updateKind ?? null, row.kbArticle ?? null, row.supersedesKb ?? null, row.productName ?? null,
  ]);
}
