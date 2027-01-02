// Wire types for the printer supplies fleet dashboard and usage report.
// Types may import from utils (one way); utils never import from here.

import type { WebPages } from '../utils/networkPorts';
import type { SupplyKind, SupplyLevelState } from '../utils/printerMib';
import type { PageBreak, PrinterState } from '../utils/printerDerivations';

export interface PrinterSupplyView {
  instance: string;
  label: string;
  colorant: string | null;
  type: string | null;
  kind: SupplyKind;
  percent: number | null;
  levelState: SupplyLevelState;
  runsOutInDays: number | null;
  runsOutCapped: boolean;
  estimateBasis: { fromPercent: number; toPercent: number; spanDays: number } | null;
  lastReplacedOn: string | null;
}

export interface PrinterFleetRow {
  assetId: string;
  name: string;
  orgId: string;
  orgName: string;
  siteId: string;
  siteName: string | null;
  ipAddress: string | null;
  manufacturer: string | null;
  model: string | null;
  serialNumber: string | null;
  state: PrinterState;
  stateReason: string | null;
  lastPolledAt: string | null;
  lifeCount: number | null;
  pages30d: number | null;
  pages30dPartial: boolean;
  errors: string[];
  supplies: PrinterSupplyView[];
  /** `findWebPages` of the stored open ports. An older API sends none. */
  webPages: WebPages;
}

export interface PrinterFleetSummary {
  monitored: number;
  low: number;
  critical: number;
  runsOutSoon: number;
  notReporting: number;
  notMonitored: number;
}

export interface PrinterFleetResponse {
  generatedAt: string;
  /** The list holds the first printers only. */
  truncated: boolean;
  /**
   * The supply history was too long to read. No supply then has a run-out
   * estimate or a replacement date, so `summary.runsOutSoon` is not a count,
   * and a printer that is low only by its estimate is not counted as low.
   */
  supplyHistoryTruncated: boolean;
  summary: PrinterFleetSummary;
  printers: PrinterFleetRow[];
}

export interface PrinterUsageRow {
  assetId: string;
  name: string;
  siteName: string | null;
  serialNumber: string | null;
  startCount: number | null;
  endCount: number | null;
  pages: number;
  pagesPerDay: number | null;
  daysCovered: number;
  partial: boolean;
  firstReadingOn: string | null;
  breaks: PageBreak[];
  replaced: Array<{ label: string; on: string }>;
}

export interface PrinterUsageOrg {
  orgId: string;
  orgName: string;
  totalPages: number;
  printerCount: number;
  replacements: number;
  printers: PrinterUsageRow[];
}

export interface PrinterUsageResponse {
  range: { from: string; to: string; days: number };
  truncated: boolean;
  orgs: PrinterUsageOrg[];
}
