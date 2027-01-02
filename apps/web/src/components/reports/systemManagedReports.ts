import type { ReportType } from '@breeze/shared';

/**
 * Report types the API owns end to end: the AI schedule creates the definition,
 * fires the run, and stores the snapshot, so every mutating route
 * (create/update/delete/generate/reauthorize) answers
 * `409 { error: 'system_managed_report' }`. Mirrors
 * `isSystemManagedReportDefinition` in `apps/api/src/routes/reports/helpers.ts`
 * — keep the two in sync.
 */
const SYSTEM_MANAGED_REPORT_TYPES = new Set<ReportType>(['ai_org_narrative', 'ai_fleet_design']);

export function isSystemManagedReportType(type: ReportType): boolean {
  return SYSTEM_MANAGED_REPORT_TYPES.has(type);
}
