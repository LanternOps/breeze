/**
 * The Storage section of the Hardware Lifecycle PDF (disk space over time,
 * #13090): drives projected to fill within 90 and 180 days and the fastest
 * growers, from the `storage` block the generator stored with the run.
 *
 * Pure rendering over the persisted block; `today` is the run's own generated
 * day, so a re-rendered run reads the same on any later day. The parent
 * renderer passes its own `ensureSpace` and `drawProse` so this module never
 * imports it back. Customer-facing and English-only: "drive", never "volume";
 * ASCII strings only (the WinAnsi font).
 */
import type { jsPDF } from 'jspdf';
import { autoTable, type CellHookData } from 'jspdf-autotable';
import type {
  HardwareLifecycleStorageRow,
  HardwareLifecycleStorageSection,
} from '../types/hardwareLifecycleReport';
import { formatStorageDay, storageFullDateLabel } from '../utils/hardwareLifecycleStorage';
import { formatPacePerMonth, formatStorageBytes } from '../utils/storageFormat';
import type { PdfChrome } from './hardwareLifecyclePdf';

export type StorageSectionHelpers = {
  ensureSpace: (doc: jsPDF, chrome: PdfChrome, y: number, needed: number) => number;
  drawProse: (doc: jsPDF, chrome: PdfChrome, text: string, y: number, size?: number) => number;
};

export const STORAGE_ESTIMATED_FOOTNOTE =
  '* Estimated: based partly on system-drive measurements from before daily disk history began.';

type Col = { label: string; w: number; halign: 'left' | 'right' };
// Widths are relative; scaled to the content width.
const COLUMNS: Col[] = [
  { label: 'Device', w: 58, halign: 'left' },
  { label: 'Drive', w: 46, halign: 'left' },
  { label: 'In use / size', w: 34, halign: 'right' },
  { label: 'Growth', w: 28, halign: 'right' },
  { label: 'Full', w: 36, halign: 'left' },
  { label: 'Needed in 1 year', w: 24, halign: 'right' },
  { label: 'Needed in 3 years', w: 24, halign: 'right' },
];
const DEVICE_COL = 0;
const DRIVE_COL = 1;
const BODY_FONT = 8;
const SUB_FONT = 6.8;
const ROW_MIN_H = 8;
/** A mount point is a path of up to 255 characters; two lines of it are plenty. */
const MAX_DRIVE_LINES = 2;

const ink = (doc: jsPDF, c: [number, number, number]) => doc.setTextColor(c[0], c[1], c[2]);

/** Up to `maxLines` wrapped lines of `text`, the last cut with "..." when more would follow. */
function clampLines(doc: jsPDF, text: string, width: number, maxLines: number): string[] {
  // Break long unbroken runs (a deep path) at any character so nothing overflows the cell.
  const lines = (doc.splitTextToSize(text, width) as string[]).flatMap((line) => {
    if (doc.getTextWidth(line) <= width) return [line];
    const out: string[] = [];
    let cur = '';
    for (const ch of line) {
      if (cur && doc.getTextWidth(cur + ch) > width) { out.push(cur); cur = ''; }
      cur += ch;
    }
    if (cur) out.push(cur);
    return out;
  });
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  let last = kept[maxLines - 1]!;
  while (last.length > 1 && doc.getTextWidth(`${last}...`) > width) last = last.slice(0, -1);
  kept[maxLines - 1] = `${last.trimEnd()}...`;
  return kept;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** One table of drives under its own heading; returns the y below it (and its "and N more."). */
function drawStorageTable(
  doc: jsPDF,
  chrome: PdfChrome,
  helpers: StorageSectionHelpers,
  title: string,
  rows: HardwareLifecycleStorageRow[],
  total: number,
  today: string,
  startY: number,
): number {
  const { C, PAGE } = chrome;
  const contentW = PAGE.w - PAGE.mx * 2;
  const scale = contentW / COLUMNS.reduce((a, c) => a + c.w, 0);
  const widths = COLUMNS.map((c) => c.w * scale);
  const padX = 1.8;

  // The title, the table head and at least two rows stay together.
  let y = helpers.ensureSpace(doc, chrome, startY, 10 + 7 + ROW_MIN_H * Math.min(2, rows.length));
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  ink(doc, C.ink);
  doc.text(title, PAGE.mx, y + 4);
  y += 6.5;

  // Measure with the face the cells are drawn in.
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(BODY_FONT);
  const driveLines = rows.map((r) => clampLines(doc, r.mountPoint, widths[DRIVE_COL]! - padX * 2, MAX_DRIVE_LINES));
  doc.setFont('helvetica', 'bold');
  const nameLines = rows.map((r) => clampLines(doc, r.deviceName, widths[DEVICE_COL]! - padX * 2, 2));
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(SUB_FONT);
  const siteLines = rows.map((r) => (r.site ? clampLines(doc, r.site, widths[DEVICE_COL]! - padX * 2, 1) : []));

  const columnStyles: Record<number, { cellWidth: number; halign: Col['halign'] }> = {};
  COLUMNS.forEach((c, i) => { columnStyles[i] = { cellWidth: widths[i]!, halign: c.halign }; });
  const continuationTop = PAGE.bandH + 6 + 12;

  autoTable(doc, {
    startY: y,
    margin: { top: continuationTop, left: PAGE.mx, right: PAGE.mx, bottom: 16 },
    head: [COLUMNS.map((c) => ({ content: c.label, styles: { halign: c.halign } }))],
    body: rows.map((r, i) => [
      // The device cell is drawn by hand (bold name, muted site underneath);
      // its text here only sizes the row.
      [...nameLines[i]!, ...siteLines[i]!].join('\n'),
      driveLines[i]!.join('\n'),
      `${formatStorageBytes(r.inUseBytes)} / ${formatStorageBytes(r.totalBytes)}`,
      formatPacePerMonth(r.paceBytesPerDay),
      `${storageFullDateLabel(r.projectedFullOn, today)}${r.estimated ? ' *' : ''}`,
      formatStorageBytes(r.needBytes1y),
      formatStorageBytes(r.needBytes3y),
    ]),
    theme: 'grid',
    rowPageBreak: 'avoid',
    styles: { fontSize: BODY_FONT, cellPadding: { top: 1.4, bottom: 1.4, left: padX, right: padX }, minCellHeight: ROW_MIN_H, lineColor: C.rule, lineWidth: 0.1, textColor: C.ink, valign: 'middle', overflow: 'linebreak' },
    headStyles: { fillColor: C.panel, textColor: C.ink, fontStyle: 'bold', fontSize: 7.5, lineColor: C.rule, lineWidth: 0.1, minCellHeight: 7 },
    alternateRowStyles: { fillColor: C.zebra },
    columnStyles,
    willDrawCell: (data: CellHookData) => {
      if (data.section !== 'body' || data.column.index !== DEVICE_COL) return;
      // The row is already sized; didDrawCell draws the two faces itself, so
      // the name is drawn (and extracted from the PDF) once.
      data.cell.text = [];
    },
    didDrawCell: (data: CellHookData) => {
      if (data.section !== 'body' || data.column.index !== DEVICE_COL) return;
      const i = data.row.index;
      const names = nameLines[i] ?? [];
      const sites = siteLines[i] ?? [];
      const nameH = names.length * BODY_FONT * 0.42;
      const siteH = sites.length * SUB_FONT * 0.42;
      let ty = data.cell.y + (data.cell.height - nameH - siteH) / 2 + BODY_FONT * 0.33;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(BODY_FONT);
      ink(doc, C.ink);
      for (const line of names) { doc.text(line, data.cell.x + padX, ty); ty += BODY_FONT * 0.42; }
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(SUB_FONT);
      ink(doc, C.muted);
      for (const line of sites) { doc.text(line, data.cell.x + padX, ty + 0.4); ty += SUB_FONT * 0.42; }
    },
    // Table-relative page 1 is the page the table started on, whose chrome is
    // already drawn; a continuation page needs chrome and its own heading.
    didDrawPage: (data) => {
      if (data.pageNumber <= 1) return;
      chrome.drawHeaderBand(doc);
      chrome.drawFooter(doc);
      chrome.drawSectionHeading(doc, `${title} (continued)`, PAGE.bandH + 10);
    },
  });
  const t = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable;
  y = typeof t?.finalY === 'number' ? t.finalY : y;

  const more = total - rows.length;
  if (more > 0) y = helpers.drawProse(doc, chrome, `and ${more} more.`, y + 4, 8.5);
  return y + 2;
}

/**
 * Draws the section under the heading "Storage" and returns the y below it.
 * Called only for a run whose summary carries a `storage` block.
 */
export function drawStorageSection(
  doc: jsPDF,
  chrome: PdfChrome,
  storage: HardwareLifecycleStorageSection,
  today: string,
  y: number,
  helpers: StorageSectionHelpers,
): number {
  const { C, PAGE } = chrome;
  y = helpers.ensureSpace(doc, chrome, y, 30);
  y = chrome.drawSectionHeading(doc, 'Storage', y + 4);

  if (!storage.forecastsComputedFor) {
    return helpers.drawProse(
      doc,
      chrome,
      'Storage forecasts are not available yet. Each drive needs about three weeks of daily history.',
      y + 1,
    );
  }

  y = helpers.drawProse(
    doc,
    chrome,
    `Projections as of ${formatStorageDay(storage.forecastsComputedFor)}. Growth is the typical change in space used per month, from each drive's daily history.`,
    y + 1,
  );

  const totals = storage.totals ?? { within90: 0, within180: 0, fastestGrowers: 0 };
  const within90 = Array.isArray(storage.within90) ? storage.within90 : [];
  const within180 = Array.isArray(storage.within180) ? storage.within180 : [];
  const growers = Array.isArray(storage.fastestGrowers) ? storage.fastestGrowers : [];

  if (totals.within90 === 0 && totals.within180 === 0) {
    y = helpers.drawProse(doc, chrome, 'No drives are projected to fill within 180 days.', y + 1);
  }
  if (storage.gatheringCount > 0) {
    const n = storage.gatheringCount;
    y = helpers.drawProse(doc, chrome, `${plural(n, 'drive is', 'drives are')} still gathering history.`, y + 0.5);
  }

  if (within90.length > 0) y = drawStorageTable(doc, chrome, helpers, 'Projected to fill within 90 days', within90, totals.within90, today, y + 2);
  if (within180.length > 0) y = drawStorageTable(doc, chrome, helpers, 'Projected to fill in 91 to 180 days', within180, totals.within180, today, y + 2);
  if (growers.length > 0) y = drawStorageTable(doc, chrome, helpers, 'Fastest-growing drives', growers, totals.fastestGrowers, today, y + 2);

  if ([...within90, ...within180, ...growers].some((r) => r.estimated)) {
    y = helpers.ensureSpace(doc, chrome, y, 6);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    ink(doc, C.faint);
    doc.text(STORAGE_ESTIMATED_FOOTNOTE, PAGE.mx, y + 3.8);
    y += 4.5;
  }
  return y;
}
