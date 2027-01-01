import { inflateSync } from 'node:zlib';

/** A report PDF as searchable latin1. A stream that does not inflate throws, so "does not contain" checks cannot pass on unread text. */
export function pdfText(pdf: Buffer): string {
  return pdf.toString('latin1').replace(/(?<=(?<!end)stream\r?\n)[\s\S]*?(?=\nendstream)/g, (stream) =>
    inflateSync(Buffer.from(stream, 'latin1')).toString('latin1'));
}
