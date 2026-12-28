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

export function buildPdfHtml(
  labels: { title: string; reportTitle: string; generated: string },
  sections: ReportSection[],
): string {
  const cells = (tag: "td" | "th", values: string[]) =>
    `<tr>${values.map((value) => `<${tag}>${escapeHtml(value)}</${tag}>`).join("")}</tr>`;
  const body = sections
    .map(({ title, rows, columns, notes = [] }) =>
      [
        `<h2>${escapeHtml(title)}</h2>`,
        rows.length > 0
          ? `<table>${columns ? `<thead>${cells("th", ["", ...columns])}</thead>` : ""}<tbody>${rows.map((row) => cells("td", row)).join("")}</tbody></table>`
          : "",
        ...notes.map((note) => `<p>${escapeHtml(note)}</p>`),
      ].join("\n"),
    )
    .join("\n");

  return `<!DOCTYPE html>
<html>
  <head>
    <title>${escapeHtml(labels.title)}</title>
  </head>
  <body>
    <h1>${escapeHtml(labels.reportTitle)}</h1>
    <div>${escapeHtml(labels.generated)}</div>
    ${body}
  </body>
</html>`;
}
