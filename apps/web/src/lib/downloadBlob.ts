/** Some browsers read the address only after the click: freed in the same tick, the file can be empty. */
const REVOKE_DELAY_MS = 60_000;

const UTF8_MARK = [0xef, 0xbb, 0xbf];

/** Excel reads a CSV without this mark in the code page of the computer, and an umlaut becomes two wrong letters. */
async function withUtf8Mark(csv: Blob): Promise<Blob> {
  const start = new Uint8Array(await csv.slice(0, UTF8_MARK.length).arrayBuffer());
  if (UTF8_MARK.every((byte, i) => start[i] === byte)) return csv;
  return new Blob(['\uFEFF', csv], { type: csv.type });
}

/**
 * Trigger a browser file download from a Blob.
 *
 * Lives here rather than in `components/reports/reportExport.ts` for the same
 * reason `lib/csvExport.ts` does: that module pulls in the jsPDF-backed report
 * PDF builder, so a non-report exporter (e.g. the quote "to be ordered" CSV)
 * that only needs the download primitive would drag a PDF library into its
 * island bundle. `reportExport` re-exports this name for existing importers.
 *
 * A `text/csv` file gets the UTF-8 mark, once, so its download starts a moment
 * later; every other file starts within this call.
 */
export async function downloadBlob(blob: Blob, filename: string): Promise<void> {
  const file = /^text\/csv\b/i.test(blob.type) ? await withUtf8Mark(blob) : blob;
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
}
