import { afterEach, describe, expect, it, vi } from 'vitest';
import { cvrfRevision, fetchCvrf, listUpdateMonths, parseCvrf, severityFromCvss } from './msrcClient';
import sample from './__fixtures__/msrc-sample.json';

describe('parseCvrf', () => {
  it('emits one record per affected product with a FixedBuild', () => {
    const { records } = parseCvrf(sample);

    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      expect(record.cveId).toMatch(/^CVE-\d{4}-\d+$/);
      expect(record.fixedBuild).toBeTruthy();
      expect(record.productName).toBeTruthy();
      expect(
        typeof record.cvssScore === 'number' || record.cvssScore === null
      ).toBe(true);
    }
  });

  it('derives a CVSS-bucket severity when score present', () => {
    const record = parseCvrf(sample).records.find((item) => item.cvssScore != null);

    expect(record).toBeDefined();
    expect(['critical', 'high', 'medium', 'low']).toContain(record?.severity);
  });

  it('severityFromCvss returns the lowercase buckets the API filters on (#11902)', () => {
    expect([9.8, 9, 8.9, 7, 6.9, 4, 3.9, 0.1, 0, null].map(severityFromCvss)).toEqual([
      'critical', 'critical', 'high', 'high', 'medium', 'medium', 'low', 'low', null, null,
    ]);
  });

  describe('malformed CVE ids (#2261)', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const malformedCveId = 'CVE-2023-38039 mariner - do not use this one';
    const doc = {
      ProductTree: {
        FullProductName: [
          { ProductID: '1', CPE: 'cpe:2.3:o:microsoft:cbl-mariner:*:*:*:*:*:*:*:*', Value: 'CBL Mariner 2.0 x64' },
        ],
      },
      Vulnerability: [
        {
          // The literal malformed record Microsoft ships in the CBL-Mariner
          // CVRF feed — 44 chars, longer than vulnerabilities.cve_id varchar(32).
          CVE: malformedCveId,
          Remediations: [{ Type: 2, FixedBuild: '2.0.20230801', ProductID: ['1'] }],
        },
        {
          CVE: 'CVE-2023-38040',
          Remediations: [{ Type: 2, FixedBuild: '2.0.20230801', ProductID: ['1'] }],
        },
      ],
    };

    it('drops the malformed record and keeps valid siblings', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const { records, skippedCveIds, skippedCount, entryCount } = parseCvrf(doc);

      expect(records).toHaveLength(1);
      expect(records[0]?.cveId).toBe('CVE-2023-38040');
      expect(skippedCveIds).toEqual(new Set([malformedCveId]));
      expect(skippedCount).toBe(1);
      expect(entryCount).toBe(2);
    });

    it('warns once with the offending id', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      parseCvrf(doc);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain(malformedCveId);
    });

    // #2427: Microsoft ships the SAME bogus literal on every affected Mariner
    // entry, so a distinct-id count would render a mass drop as 1 and keep the
    // skip ratio at ~0. Count dropped ENTRIES.
    it('counts a REPEATED malformed id once per dropped entry, not once per distinct id', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const repeated = {
        ...doc,
        Vulnerability: [
          ...Array.from({ length: 20 }, () => doc.Vulnerability[0]),
          doc.Vulnerability[1],
        ],
      };

      const { records, skippedCveIds, skippedCount, entryCount } = parseCvrf(repeated);

      expect(records).toHaveLength(1);
      expect(skippedCveIds.size).toBe(1);
      expect(skippedCount).toBe(20);
      expect(entryCount).toBe(21);
    });

    it('throws when EVERY CVE id is malformed (probable feed format change)', () => {
      const allMalformed = {
        ...doc,
        Vulnerability: [doc.Vulnerability[0]],
      };

      expect(() => parseCvrf(allMalformed)).toThrow(/probable upstream feed format change/);
    });
  });
});

describe('MSRC fetches are bounded in time and size', () => {
  const CAP = 64 * 1024 * 1024;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(response: () => Response) {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => response());
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  // A body of `padding` bytes of JSON whitespace and then `tail`, produced lazily so a reader that stops early
  // never builds it.
  function paddedBody(padding: number, tail: string): ReadableStream<Uint8Array> {
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    let sent = 0;
    let done = false;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent < padding) {
          const n = Math.min(chunk.length, padding - sent);
          sent += n;
          controller.enqueue(n === chunk.length ? chunk : chunk.subarray(0, n));
        } else if (!done) {
          done = true;
          controller.enqueue(new TextEncoder().encode(tail));
        } else {
          controller.close();
        }
      },
    });
  }

  it('reads a CVRF document within the limits', async () => {
    const fetchMock = stubFetch(() => new Response(JSON.stringify(sample), { status: 200 }));
    await expect(fetchCvrf('2024-Jan')).resolves.toEqual(sample);
    expect(fetchMock.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('passes an abort signal to the update list request', async () => {
    const fetchMock = stubFetch(() => new Response(JSON.stringify({ value: [{ ID: '2024-Jan' }] }), { status: 200 }));
    await expect(listUpdateMonths()).resolves.toEqual(['2024-Jan']);
    expect(fetchMock.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('refuses a CVRF response that declares more bytes than the cap', async () => {
    stubFetch(() => new Response('{}', { status: 200, headers: { 'content-length': String(CAP + 1) } }));
    await expect(fetchCvrf('2024-Jan')).rejects.toThrow(/too large/i);
  });

  it('stops reading a CVRF response once it passes the cap', async () => {
    stubFetch(() => new Response(paddedBody(CAP + 1, '{}'), { status: 200 }));
    await expect(fetchCvrf('2024-Jan')).rejects.toThrow(/too large/i);
  });
});

describe('cvrfRevision', () => {
  it('uses the document release date when present', () => {
    expect(cvrfRevision({ DocumentTracking: { CurrentReleaseDate: '2025-09-09T07:00:00' } }))
      .toBe('2025-09-09T07:00:00');
  });

  it('falls back to a content hash that follows the content', () => {
    const first = cvrfRevision({ Vulnerability: [{ CVE: 'CVE-2025-10001' }] });
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(cvrfRevision({ Vulnerability: [{ CVE: 'CVE-2025-10001' }] })).toBe(first);
    expect(cvrfRevision({ Vulnerability: [{ CVE: 'CVE-2025-10002' }] })).not.toBe(first);
  });
});
