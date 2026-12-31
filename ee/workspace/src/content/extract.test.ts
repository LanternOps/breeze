import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { extractContent } from './extract';

const FIXTURES_DIR = path.join(__dirname, '..', '__tests__', 'fixtures');

const EML = Buffer.from([
  'From: Paul Deluca <pdeluca@fairoaksca.gov>',
  'To: Maria Cortez <mcortez@aldercreekeng.com>',
  'Cc: Ray Otero <rotero@fairoaksca.gov>',
  'Subject: RE: PO 4021 - pipe submittal resubmittal',
  'Date: 16 Jul 2024 08:26:40 -0700',
  '',
  'Maria,',
  '',
  'Only DR-18 was approved for PO 4021.',
  '',
  'Paul',
].join('\r\n'));

describe('extractContent', () => {
  it('extracts markdown as utf8 with a sha256 of the bytes', async () => {
    const bytes = Buffer.from('# Grant of Easement\n\nHenderson Road Water Main Replacement Project.');
    const r = await extractContent('scan_0034.md', bytes, 2 * 1024 * 1024);
    expect(r.status).toBe('extracted');
    if (r.status !== 'extracted') return;
    expect(r.text).toContain('Grant of Easement');
    expect(r.contentHash).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(r.emailMeta).toBeNull();
  });

  it('treats .TXT (any case) as text', async () => {
    const r = await extractContent('SCAN0007.TXT', Buffer.from('RECORD OF SURVEY'), 1024);
    expect(r.status).toBe('extracted');
  });

  // mailparser 3.15 reads a byte order mark as the end of the headers.
  it('reads the headers of an .eml that starts with a byte order mark', async () => {
    const plain = await extractContent('a.eml', EML, 2 * 1024 * 1024);
    const marked = await extractContent('a.eml', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), EML]), 2 * 1024 * 1024);
    if (plain.status !== 'extracted' || marked.status !== 'extracted') throw new Error('not extracted');
    expect(marked.emailMeta?.subject).toBeTruthy();
    expect(marked.emailMeta).toEqual(plain.emailMeta);
    expect(marked.text).toBe(plain.text);
  });

  it('parses .eml: searchable text includes subject, participants, and body; emailMeta is structured', async () => {
    const r = await extractContent('new - re PO 4021.eml', EML, 2 * 1024 * 1024);
    expect(r.status).toBe('extracted');
    if (r.status !== 'extracted') return;
    expect(r.text).toContain('RE: PO 4021 - pipe submittal resubmittal');
    expect(r.text).toContain('Only DR-18 was approved');
    expect(r.text).toContain('pdeluca@fairoaksca.gov');
    expect(r.emailMeta).toMatchObject({
      from: expect.stringContaining('pdeluca@fairoaksca.gov'),
      subject: 'RE: PO 4021 - pipe submittal resubmittal',
    });
    expect(r.emailMeta?.to?.[0]).toContain('mcortez@aldercreekeng.com');
  });

  it('captures messageId, angle brackets stripped and lowercased, when the header is present', async () => {
    const bytes = await readFile(path.join(FIXTURES_DIR, 'emails', 'with-message-id.eml'));
    const r = await extractContent('with-message-id.eml', bytes, 2 * 1024 * 1024);
    expect(r.status).toBe('extracted');
    if (r.status !== 'extracted') return;
    expect(r.emailMeta?.messageId).toBe('caf7x2q9abc123@mail.fairoaksca.gov');
  });

  it('leaves messageId absent (and the rest of meta unchanged) for mail with no Message-ID header', async () => {
    const bytes = await readFile(
      path.join(FIXTURES_DIR, 'estate', 'Emails', '2023-041', 'po-4021-issued.eml'),
    );
    const r = await extractContent('po-4021-issued.eml', bytes, 2 * 1024 * 1024);
    expect(r.status).toBe('extracted');
    if (r.status !== 'extracted') return;
    expect(r.emailMeta?.messageId).toBeUndefined();
    expect(r.emailMeta).toMatchObject({
      from: expect.stringContaining('pdeluca@fairoaksca.gov'),
      subject: 'PO 4021 issued',
    });
  });

  it('converts an HTML-only mail through html-to-text, not the tag-strip fallback', async () => {
    const eml = Buffer.from([
      'From: Sender <sender@example.com>',
      'To: Reader <reader@example.com>',
      'Subject: Html only',
      'Message-ID: <html-only@example.com>',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<div><p>Hello &amp; welcome</p><ul><li>first</li><li>second</li></ul></div>',
    ].join('\r\n'));
    const r = await extractContent('html-only.eml', eml, 2 * 1024 * 1024);
    expect(r.status).toBe('extracted');
    if (r.status !== 'extracted') return;
    // Decoded entities and list bullets only come from the parsed document.
    expect(r.text).toContain('Hello & welcome');
    expect(r.text).toMatch(/^ \* first$/m);
    expect(r.text).toMatch(/^ \* second$/m);
  });

  it('skips unknown extensions as binary', async () => {
    const r = await extractContent('photo.jpg', Buffer.from([0xff, 0xd8, 0xff]), 1024);
    expect(r.status).toBe('skipped_binary');
  });

  it('skips oversized files', async () => {
    const r = await extractContent('big.md', Buffer.alloc(2048, 97), 1024);
    expect(r.status).toBe('skipped_too_large');
  });
});
