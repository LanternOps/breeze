import { and, desc, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { auditBaselineResults } from '../db/schema';

/**
 * The newest result of each device and baseline among the rows `conditions` allow, as a subquery.
 * `deviations` stays out: it is most of a row and would be sorted with it. Conditions that hold for a whole
 * device or baseline belong on the outer query, so only the newest rows are joined.
 */
export const latestAuditBaselineResults = (conditions: SQL[]) => db
  .selectDistinctOn([auditBaselineResults.deviceId, auditBaselineResults.baselineId], {
    id: auditBaselineResults.id,
    deviceId: auditBaselineResults.deviceId,
    baselineId: auditBaselineResults.baselineId,
    compliant: auditBaselineResults.compliant,
    score: auditBaselineResults.score,
    checkedAt: auditBaselineResults.checkedAt,
  })
  .from(auditBaselineResults)
  .where(and(...conditions))
  .orderBy(auditBaselineResults.deviceId, auditBaselineResults.baselineId, desc(auditBaselineResults.checkedAt), desc(auditBaselineResults.id))
  .as('latest');
