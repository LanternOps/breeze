import { csvRow } from "@/lib/csvExport";

/** One section of the page as text. The CSV and the PDF are both written from it. */
export type ReportSection = {
  title: string;
  /** Cells after the section title; the first one names the row. */
  rows: string[][];
  /** Device names over the value columns; absent when a row holds a single value. */
  columns?: string[];
  notes?: string[];
};

export function buildCsv(head: string[], sections: ReportSection[]): string {
  const rows = [
    head,
    ...sections.flatMap(({ title, rows, notes = [] }) => [
      ...rows.map((row) => [title, ...row]),
      ...notes.map((note) => [title, note]),
    ]),
  ];
  // csvRow neutralizes spreadsheet-formula injection from agent-supplied fields.
  return rows.map(csvRow).join("\n");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Ink only: the browser prints no backgrounds unless it is told to. */
const PDF_STYLE = `
      body { font: 12px/1.4 system-ui, sans-serif; color: #111; margin: 24px; }
      h1 { font-size: 20px; margin: 0 0 4px; }
      h2 { font-size: 14px; margin: 20px 0 6px; break-after: avoid; }
      table { width: 100%; border-collapse: collapse; }
      th, td { border: 1px solid #999; padding: 4px 8px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
      thead th { border-bottom-width: 2px; }`;

export function buildPdfHtml(
  labels: {
    /** The language of the page the report is made from. */
    lang: string;
    /** Title of the window, and the name the browser offers for the PDF. */
    title: string;
    reportTitle: string;
    generated: string;
  },
  sections: ReportSection[],
): string {
  const head = (columns: string[]) =>
    `<thead><tr><td></td>${columns.map((name) => `<th scope="col">${escapeHtml(name)}</th>`).join("")}</tr></thead>`;
  const line = ([name = "", ...values]: string[]) =>
    `<tr><th scope="row">${escapeHtml(name)}</th>${values.map((value) => `<td>${escapeHtml(value)}</td>`).join("")}</tr>`;
  const body = sections
    .map(({ title, rows, columns, notes = [] }) =>
      [
        `<h2>${escapeHtml(title)}</h2>`,
        rows.length > 0
          ? `<table>${columns ? head(columns) : ""}<tbody>${rows.map(line).join("")}</tbody></table>`
          : "",
        ...notes.map((note) => `<p>${escapeHtml(note)}</p>`),
      ].join("\n"),
    )
    .join("\n");

  return `<!DOCTYPE html>
<html lang="${escapeHtml(labels.lang)}">
  <head>
    <meta charset="utf-8">
    <title>${escapeHtml(labels.title)}</title>
    <style>${PDF_STYLE}
    </style>
  </head>
  <body>
    <h1>${escapeHtml(labels.reportTitle)}</h1>
    <div>${escapeHtml(labels.generated)}</div>
    ${body}
  </body>
</html>`;
}
