import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../db';
import { softwareInventory, softwareProducts, softwareProductResolutions } from '../db/schema';
import { vulnerabilityMatchedSoftware } from './softwareInventoryScope';
import {
  RESOLVER_VERSION, VERSION_LINE_PRODUCT, buildCatalogIndex, loadCuratedDictionary, normalizeDisplayName, resolve, resolveStoreApp,
  type CatalogProduct, type Resolution, type ResolutionConfidence,
} from './cpeResolver';
import { captureException } from './sentry';

const NORMALIZED_NAME_MAX = 500; // software_product_resolutions.normalized_name
const LOG_TEXT_MAX = 100;

/**
 * The product to read the CVEs from, for a row of `software_product_resolutions` and the
 * installed version. For a `version_line` match that is the product of the same minor version,
 * or NULL when the catalog has none (#15623); otherwise the stored product.
 */
export function resolvedProductId(
  resolution: { matchedVia: SQLWrapper; softwareProductId: SQLWrapper },
  installedVersion: SQLWrapper,
): SQL<string | null> {
  return sql<string | null>`CASE WHEN ${resolution.matchedVia} = 'version_line' THEN (
    SELECT line.id FROM software_products line
    WHERE line.normalized_vendor = 'microsoft'
      AND line.normalized_name = ${`${VERSION_LINE_PRODUCT} `}::text || substring(${installedVersion} from '^[[:space:]]*v?([0-9]+[.][0-9]+)')
  ) ELSE ${resolution.softwareProductId} END`;
}

/**
 * Global pass: resolve every distinct (lower(trim(name)), lower(trim(vendor))) in
 * software_inventory against the catalog and upsert into software_product_resolutions.
 *
 * Skip only rows that are already MATCHED (software_product_id NOT NULL) at the current
 * RESOLVER_VERSION. Unmatched rows (confidence='none', product NULL) are re-resolved every
 * cycle: the catalog `software_products` grows at runtime as NVD/MSRC feeds ingest,
 * independent of RESOLVER_VERSION, so an app first seen before its catalog product exists
 * must get another chance once that product lands — otherwise its CVEs would never surface
 * until a code redeploy. Rows from an older RESOLVER_VERSION are also re-resolved.
 *
 * Names are resolved one by one; a name without a result keeps the row it had.
 * A database error ends the run.
 * System context only — software_product_resolutions and the catalog are global
 * system-only tables.
 */
export async function refreshResolutionCache(): Promise<Record<ResolutionConfidence, number>> {
  const counts: Record<ResolutionConfidence, number> = { curated: 0, exact: 0, fuzzy: 0, none: 0 };
  let attempted = 0;
  const failures: Array<{ name: string; vendor: string | null; error: unknown }> = [];

  await withSystemDbAccessContext(async () => {
    const products = await db
      .select({ id: softwareProducts.id, normalizedName: softwareProducts.normalizedName, normalizedVendor: softwareProducts.normalizedVendor, cpe: softwareProducts.cpe })
      .from(softwareProducts);

    // Catalog-health floor: with an empty catalog every resolve() returns 'none' and we
    // would overwrite every key to unmatched — a fleet-wide false "all clear" for a vuln
    // scanner, indistinguishable from a healthy no-vuln run. Refuse to touch the cache and
    // throw so the caller attributes it (Sentry) and correlation degrades against the prior
    // cache instead of silently downgrading everyone. A genuinely empty catalog (feed/ingest
    // failure, accidental wipe) is a real incident, not a quiet zero.
    if (products.length === 0) {
      throw new Error('refreshResolutionCache aborted: software_products catalog is empty — refusing to downgrade all inventory to unmatched');
    }

    const index = buildCatalogIndex(products as CatalogProduct[]);
    const curated = loadCuratedDictionary();

    // distinct SQL-reproducible keys, plus a representative original name for normalization
    const keys = await db
      .select({
        lookupName: sql<string>`lower(trim(${softwareInventory.name}))`,
        lookupVendor: sql<string | null>`lower(trim(${softwareInventory.vendor}))`,
        sampleName: sql<string>`min(${softwareInventory.name})`,
      })
      .from(softwareInventory)
      .where(vulnerabilityMatchedSoftware())
      .groupBy(sql`lower(trim(${softwareInventory.name}))`, sql`lower(trim(${softwareInventory.vendor}))`);

    // Keys already MATCHED at the current version → settled, skip. Unmatched rows
    // (software_product_id NULL) are intentionally excluded so they re-resolve as the
    // catalog grows.
    const existing = await db
      .select({
        lookupName: softwareProductResolutions.lookupName,
        lookupVendor: softwareProductResolutions.lookupVendor,
        resolverVersion: softwareProductResolutions.resolverVersion,
        softwareProductId: softwareProductResolutions.softwareProductId,
      })
      .from(softwareProductResolutions);
    const settledKeys = new Set<string>();
    for (const e of existing) {
      if (e.resolverVersion === RESOLVER_VERSION && e.softwareProductId != null) {
        settledKeys.add(`${e.lookupName}\0${e.lookupVendor ?? ''}`);
      }
    }

    for (const k of keys) {
      const dedupeKey = `${k.lookupName}\0${k.lookupVendor ?? ''}`;
      if (settledKeys.has(dedupeKey)) continue;

      attempted += 1;
      // Only the in-memory work is inside the try. The insert below stays outside it: a
      // database error aborts the transaction and must reach the caller.
      let r: Resolution;
      let normalizedName: string;
      try {
        r = resolveStoreApp(k.lookupName, k.lookupVendor, index) ?? resolve(k.sampleName, k.lookupVendor, index, curated);
        // Cut to the length of the column.
        normalizedName = normalizeDisplayName(k.sampleName).slice(0, NORMALIZED_NAME_MAX);
      } catch (error) {
        failures.push({ name: k.sampleName, vendor: k.lookupVendor, error });
        continue;
      }
      counts[r.confidence] += 1;

      await db
        .insert(softwareProductResolutions)
        .values({
          lookupName: k.lookupName,
          lookupVendor: k.lookupVendor,
          // The post-token-strip form the resolver actually keyed on (observability): what
          // "Google Chrome 120 (x64)" reduced to. This is what the column comment promises.
          normalizedName,
          softwareProductId: r.productId,
          confidence: r.confidence,
          matchedVia: r.matchedVia,
          resolverVersion: RESOLVER_VERSION,
          resolvedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [softwareProductResolutions.lookupName, softwareProductResolutions.lookupVendor],
          set: {
            softwareProductId: r.productId,
            confidence: r.confidence,
            matchedVia: r.matchedVia,
            resolverVersion: RESOLVER_VERSION,
            resolvedAt: new Date(),
          },
        });
    }
  });

  const [firstFailure] = failures;
  if (firstFailure) {
    const { name, vendor, error } = firstFailure;
    console.error(`[cpeResolution] ${failures.length} of ${attempted} names could not be resolved; the first one:`, {
      name: name.slice(0, LOG_TEXT_MAX),
      vendor: (vendor ?? '').slice(0, LOG_TEXT_MAX),
      error: String(error).slice(0, LOG_TEXT_MAX),
    });
    captureException(error);
  }
  console.log('[cpeResolution] refresh complete', counts);
  return counts;
}
