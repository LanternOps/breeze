/**
 * Tests for screenshot storage service.
 *
 * Covers:
 * - storeScreenshot creates file and DB record
 * - getScreenshot returns data for valid screenshot
 * - getScreenshot returns null for non-existent screenshot
 * - deleteExpiredScreenshots removes expired screenshots
 * - Org isolation: cannot access screenshots from other orgs
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// Mock fs/promises before importing the module
vi.mock('fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn().mockResolvedValue(Buffer.from('fake-image-data')),
  unlink: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('crypto', () => ({
  randomUUID: vi.fn(() => 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
}));

vi.mock('../db', () => {
  const insertReturning = vi.fn();
  const insertValues = vi.fn(() => ({ returning: insertReturning }));
  const insertFn = vi.fn(() => ({ values: insertValues }));

  const selectLimit = vi.fn().mockResolvedValue([{ count: 0, bytes: 0 }]);
  const selectOrderBy = vi.fn(() => ({ limit: selectLimit }));
  const selectWhere = vi.fn(() => ({ limit: selectLimit, orderBy: selectOrderBy }));
  const selectFrom = vi.fn(() => ({ where: selectWhere }));
  const selectFn = vi.fn(() => ({ from: selectFrom }));

  const deleteWhere = vi.fn().mockResolvedValue(undefined);
  const deleteFn = vi.fn(() => ({ where: deleteWhere }));

  return {
    db: {
      insert: insertFn,
      select: selectFn,
      delete: deleteFn,
      // Expose inner mocks for test configuration
      __mocks: {
        insertValues,
        insertReturning,
        selectFn,
        selectFrom,
        selectWhere,
        selectOrderBy,
        selectLimit,
        deleteFn,
        deleteWhere,
      },
    },
    runOutsideDbContext: vi.fn((fn: () => any) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
  };
});

vi.mock('../db/schema/ai', () => ({
  aiScreenshots: {
    id: 'id',
    deviceId: 'device_id',
    orgId: 'org_id',
    sessionId: 'session_id',
    storageKey: 'storage_key',
    width: 'width',
    height: 'height',
    sizeBytes: 'size_bytes',
    capturedBy: 'captured_by',
    reason: 'reason',
    expiresAt: 'expires_at',
    createdAt: 'created_at',
  },
}));

import {
  storeScreenshot,
  getScreenshot,
  deleteExpiredScreenshots,
  __screenshotStorageTestOnly,
  ScreenshotTooLargeError,
  ScreenshotQuotaExceededError,
} from './screenshotStorage';
import { db } from '../db';
import { mkdir, writeFile, readFile, unlink } from 'fs/promises';

const mocks = (db as any).__mocks;

const TEST_ORG_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_ORG_ID = '22222222-2222-2222-2222-222222222222';
const TEST_DEVICE_ID = '33333333-3333-3333-3333-333333333333';
const TEST_SCREENSHOT_ID = '44444444-4444-4444-4444-444444444444';
const MOCK_UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

describe('screenshotStorage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __screenshotStorageTestOnly.resetExpiredScanCursor();
  });

  // ─── storeScreenshot ─────────────────────────────────────────────────

  describe('storeScreenshot', () => {
    it('creates directory, writes file, and inserts DB record', async () => {
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const dbRecord = {
        id: TEST_SCREENSHOT_ID,
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/${MOCK_UUID}.jpg`,
        width: 1920,
        height: 1080,
        sizeBytes: 9, // Buffer.from('dGVzdA==', 'base64') => 4 bytes for 'test'
        capturedBy: 'agent',
        expiresAt,
      };

      mocks.insertReturning.mockResolvedValue([dbRecord]);

      const result = await storeScreenshot({
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        imageBase64: 'dGVzdGltYWdl', // 'testimage' in base64
        width: 1920,
        height: 1080,
        capturedBy: 'agent',
      });

      // Verify mkdir was called with the correct org/device subdirectory
      expect(mkdir).toHaveBeenCalledWith(
        expect.stringContaining(TEST_ORG_ID),
        { recursive: true }
      );

      // Verify writeFile was called
      expect(writeFile).toHaveBeenCalledWith(
        expect.stringContaining(`${MOCK_UUID}.jpg`),
        expect.any(Buffer)
      );

      // Verify DB insert was called
      expect(db.insert).toHaveBeenCalled();
      expect(mocks.insertValues).toHaveBeenCalledWith(
        expect.objectContaining({
          deviceId: TEST_DEVICE_ID,
          orgId: TEST_ORG_ID,
          width: 1920,
          height: 1080,
          capturedBy: 'agent',
        })
      );

      // Verify return shape
      expect(result).toHaveProperty('id', TEST_SCREENSHOT_ID);
      expect(result).toHaveProperty('storageKey');
      expect(result).toHaveProperty('width', 1920);
      expect(result).toHaveProperty('height', 1080);
      expect(result).toHaveProperty('sizeBytes');
      expect(result).toHaveProperty('expiresAt');
    });

    it('uses custom retention hours for expiry', async () => {
      const dbRecord = {
        id: TEST_SCREENSHOT_ID,
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/${MOCK_UUID}.jpg`,
        width: 800,
        height: 600,
        sizeBytes: 5,
        capturedBy: 'user',
        expiresAt: new Date(),
      };

      mocks.insertReturning.mockResolvedValue([dbRecord]);

      await storeScreenshot({
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        imageBase64: 'dGVzdA==',
        width: 800,
        height: 600,
        capturedBy: 'user',
        retentionHours: 48,
      });

      // Check that the values passed to DB include an expiresAt roughly 48 hours from now
      const insertedValues = mocks.insertValues.mock.calls[0][0];
      const expiresAt = insertedValues.expiresAt as Date;
      const expectedMin = Date.now() + 47 * 60 * 60 * 1000;
      const expectedMax = Date.now() + 49 * 60 * 60 * 1000;
      expect(expiresAt.getTime()).toBeGreaterThan(expectedMin);
      expect(expiresAt.getTime()).toBeLessThan(expectedMax);
    });

    it('removes the written file and rethrows when the DB insert fails', async () => {
      const insertErr = new Error('insert failed');
      mocks.insertReturning.mockRejectedValueOnce(insertErr);

      await expect(storeScreenshot({
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        imageBase64: 'dGVzdGltYWdl',
        width: 1920,
        height: 1080,
        capturedBy: 'helper',
      })).rejects.toBe(insertErr);

      expect(writeFile).toHaveBeenCalledTimes(1);
      const writtenPath = vi.mocked(writeFile).mock.calls[0]![0];
      expect(unlink).toHaveBeenCalledWith(writtenPath);
    });

    it('recreates the device directory once when the orphan sweep pruned it mid-capture (#8117)', async () => {
      mocks.insertReturning.mockResolvedValueOnce([{ id: TEST_SCREENSHOT_ID }]);
      vi.mocked(writeFile).mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));

      await expect(storeScreenshot({
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        imageBase64: 'dGVzdGltYWdl',
        width: 1920,
        height: 1080,
        capturedBy: 'helper',
      })).resolves.toMatchObject({ id: TEST_SCREENSHOT_ID });

      expect(mkdir).toHaveBeenCalledTimes(2);
      expect(writeFile).toHaveBeenCalledTimes(2);
    });

    it('does not retry a write that failed for any other reason', async () => {
      const diskFull = Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      vi.mocked(writeFile).mockRejectedValueOnce(diskFull);

      await expect(storeScreenshot({
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        imageBase64: 'dGVzdGltYWdl',
        width: 1920,
        height: 1080,
        capturedBy: 'helper',
      })).rejects.toBe(diskFull);
      expect(writeFile).toHaveBeenCalledTimes(1);
    });

    it('removes the written file when the insert returns no row', async () => {
      mocks.insertReturning.mockResolvedValueOnce([]);

      await expect(storeScreenshot({
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        imageBase64: 'dGVzdGltYWdl',
        width: 1920,
        height: 1080,
        capturedBy: 'helper',
      })).rejects.toThrow('Failed to store screenshot record in database');

      const writtenPath = vi.mocked(writeFile).mock.calls[0]![0];
      expect(unlink).toHaveBeenCalledWith(writtenPath);
    });

    it('still surfaces the insert error when removing the file also fails', async () => {
      const insertErr = new Error('insert failed');
      mocks.insertReturning.mockRejectedValueOnce(insertErr);
      vi.mocked(unlink).mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(storeScreenshot({
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        imageBase64: 'dGVzdGltYWdl',
        width: 1920,
        height: 1080,
        capturedBy: 'helper',
      })).rejects.toBe(insertErr);

      expect(errSpy).toHaveBeenCalled();
      errSpy.mockRestore();
    });

    it('rejects an oversized image before touching the filesystem or DB', async () => {
      // 1,600,001 bytes decoded — one byte over the default MAX_SCREENSHOT_BYTES.
      const oversized = Buffer.alloc(1_600_001, 'a').toString('base64');

      await expect(storeScreenshot({
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        imageBase64: oversized,
        width: 1920,
        height: 1080,
        capturedBy: 'helper',
      })).rejects.toBeInstanceOf(ScreenshotTooLargeError);

      expect(mkdir).not.toHaveBeenCalled();
      expect(writeFile).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects a new screenshot once the device is at its live-count quota', async () => {
      mocks.selectLimit.mockResolvedValueOnce([{ count: 20, bytes: 1000 }]);

      await expect(storeScreenshot({
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        imageBase64: 'dGVzdGltYWdl',
        width: 1920,
        height: 1080,
        capturedBy: 'helper',
      })).rejects.toBeInstanceOf(ScreenshotQuotaExceededError);

      expect(writeFile).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects a new screenshot once the device is at its live-byte quota', async () => {
      // Under the count quota (20) but the incoming image would push total
      // live bytes over MAX_SCREENSHOT_BYTES_PER_DEVICE (20 * 1,600,000).
      mocks.selectLimit.mockResolvedValueOnce([{ count: 5, bytes: 20 * 1_600_000 }]);

      await expect(storeScreenshot({
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        imageBase64: 'dGVzdGltYWdl',
        width: 1920,
        height: 1080,
        capturedBy: 'helper',
      })).rejects.toBeInstanceOf(ScreenshotQuotaExceededError);

      expect(writeFile).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  // ─── getScreenshot ───────────────────────────────────────────────────

  describe('getScreenshot', () => {
    it('returns data and record for a valid screenshot', async () => {
      const dbRecord = {
        id: TEST_SCREENSHOT_ID,
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/somefile.jpg`,
        width: 1920,
        height: 1080,
        sizeBytes: 100,
        capturedBy: 'agent',
        expiresAt: new Date(Date.now() + 86400000),
      };

      mocks.selectLimit.mockResolvedValue([dbRecord]);

      const result = await getScreenshot(TEST_SCREENSHOT_ID, TEST_ORG_ID);

      expect(result).not.toBeNull();
      expect(result!.data).toBeInstanceOf(Buffer);
      expect(result!.record).toEqual(dbRecord);
      expect(readFile).toHaveBeenCalledWith(
        expect.stringContaining('somefile.jpg')
      );
    });

    it('returns null when screenshot does not exist in DB', async () => {
      mocks.selectLimit.mockResolvedValue([]);

      const result = await getScreenshot('nonexistent-id', TEST_ORG_ID);

      expect(result).toBeNull();
    });

    it('returns null when file read fails', async () => {
      const dbRecord = {
        id: TEST_SCREENSHOT_ID,
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/missing.jpg`,
        width: 1920,
        height: 1080,
        sizeBytes: 100,
        capturedBy: 'agent',
        expiresAt: new Date(Date.now() + 86400000),
      };

      mocks.selectLimit.mockResolvedValue([dbRecord]);
      vi.mocked(readFile).mockRejectedValueOnce(new Error('ENOENT'));

      const result = await getScreenshot(TEST_SCREENSHOT_ID, TEST_ORG_ID);

      expect(result).toBeNull();
    });

    it('enforces org isolation - returns null for wrong orgId', async () => {
      // The DB query uses AND(id=?, orgId=?) so it won't find records from other orgs
      mocks.selectLimit.mockResolvedValue([]);

      const result = await getScreenshot(TEST_SCREENSHOT_ID, OTHER_ORG_ID);

      expect(result).toBeNull();
      // Verify the DB query was called (the where clause filters by orgId)
      expect(db.select).toHaveBeenCalled();
    });
  });

  // ─── deleteExpiredScreenshots ────────────────────────────────────────

  describe('deleteExpiredScreenshots', () => {
    it('reads expired rows in bounded pages ordered by id, and stops at a short page', async () => {
      const row = (n: number) => ({
        id: `expired-${String(n).padStart(4, '0')}`,
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/p${n}.jpg`,
        expiresAt: new Date(Date.now() - 86400000),
      });
      const page = __screenshotStorageTestOnly.EXPIRED_SCAN_PAGE_SIZE;
      mocks.selectLimit
        .mockResolvedValueOnce(Array.from({ length: page }, (_, i) => row(i)))
        .mockResolvedValueOnce([row(page)]);

      const count = await deleteExpiredScreenshots();

      expect(count).toBe(page + 1);
      expect(mocks.selectOrderBy).toHaveBeenCalledTimes(2);
      expect(mocks.selectLimit).toHaveBeenNthCalledWith(1, page);
      expect(mocks.selectLimit).toHaveBeenNthCalledWith(2, page);
    });

    it('stops after a bounded number of pages in one run', async () => {
      const page = __screenshotStorageTestOnly.EXPIRED_SCAN_PAGE_SIZE;
      let n = 0;
      mocks.selectLimit.mockImplementation(async () => Array.from({ length: page }, () => {
        n += 1;
        return {
          id: `expired-${n}`,
          deviceId: TEST_DEVICE_ID,
          orgId: TEST_ORG_ID,
          storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/q${n}.jpg`,
          expiresAt: new Date(Date.now() - 86400000),
        };
      }));
      try {
        await deleteExpiredScreenshots();
        expect(mocks.selectLimit.mock.calls.length).toBe(__screenshotStorageTestOnly.EXPIRED_SCAN_MAX_PAGES);
      } finally {
        mocks.selectLimit.mockReset();
        mocks.selectLimit.mockResolvedValue([{ count: 0, bytes: 0 }]);
      }
    });

    describe('a backlog larger than one run', () => {
      const page = () => __screenshotStorageTestOnly.EXPIRED_SCAN_PAGE_SIZE;
      const perRun = () => page() * __screenshotStorageTestOnly.EXPIRED_SCAN_MAX_PAGES;
      const idOf = (n: number) => `expired-${String(n).padStart(6, '0')}`;
      /** The keyset cursor a page query names, if any (the last `expired-` id bound in its WHERE). */
      const cursorOf = (condition: unknown): string | null => {
        const params = new PgDialect().sqlToQuery(condition as SQL).params;
        const ids = params.filter((p): p is string => typeof p === 'string' && p.startsWith('expired-'));
        return ids.at(-1) ?? null;
      };
      let cursors: Array<string | null> = [];

      beforeEach(() => {
        cursors = [];
      });

      function serveRows(count: number) {
        const rows = Array.from({ length: count }, (_, n) => ({
          id: idOf(n),
          deviceId: TEST_DEVICE_ID,
          orgId: TEST_ORG_ID,
          storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/${idOf(n)}.jpg`,
          expiresAt: new Date(Date.now() - 86400000),
        }));
        mocks.selectWhere.mockImplementation((condition: unknown) => {
          const cursor = cursorOf(condition);
          cursors.push(cursor);
          const after = rows.filter((row) => cursor === null || row.id > cursor);
          const limit = vi.fn(async (n: number) => after.slice(0, n));
          return { limit, orderBy: vi.fn(() => ({ limit })) };
        });
      }

      it('a later run carries on past rows an earlier run could not remove, then starts again from the first', async () => {
        // Every file of the first full run fails to unlink; the one after it can be removed.
        const stuck = perRun();
        serveRows(stuck + 1);
        vi.mocked(unlink).mockImplementation(async (path) => {
          if (!String(path).includes(idOf(stuck))) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        });
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          expect(await deleteExpiredScreenshots()).toBe(0);
          expect(cursors[0]).toBeNull();

          expect(await deleteExpiredScreenshots()).toBe(1);
          expect(unlink).toHaveBeenLastCalledWith(expect.stringContaining(`${idOf(stuck)}.jpg`));

          // The end was reached, so the next run starts from the first row again.
          cursors = [];
          await deleteExpiredScreenshots();
          expect(cursors[0]).toBeNull();
        } finally {
          errSpy.mockRestore();
          vi.mocked(unlink).mockReset();
          mocks.selectWhere.mockReset();
          mocks.selectWhere.mockImplementation(() => ({ limit: mocks.selectLimit, orderBy: mocks.selectOrderBy }));
        }
      });
    });

    it('deletes expired screenshots from filesystem and DB', async () => {
      const expired1 = {
        id: 'expired-1',
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/old1.jpg`,
        expiresAt: new Date(Date.now() - 86400000),
      };
      const expired2 = {
        id: 'expired-2',
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/old2.jpg`,
        expiresAt: new Date(Date.now() - 86400000),
      };

      mocks.selectLimit.mockResolvedValueOnce([expired1, expired2]);

      const count = await deleteExpiredScreenshots();

      expect(count).toBe(2);
      expect(unlink).toHaveBeenCalledTimes(2);
      expect(unlink).toHaveBeenCalledWith(expect.stringContaining('old1.jpg'));
      expect(unlink).toHaveBeenCalledWith(expect.stringContaining('old2.jpg'));
      // DB delete called for each record
      expect(db.delete).toHaveBeenCalledTimes(2);
    });

    it('keeps the row when the file cannot be removed, so the next sweep retries', async () => {
      const stuck = {
        id: 'expired-stuck',
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/stuck.jpg`,
        expiresAt: new Date(Date.now() - 86400000),
      };
      const gone = {
        id: 'expired-gone',
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/gone.jpg`,
        expiresAt: new Date(Date.now() - 86400000),
      };

      mocks.selectLimit.mockResolvedValueOnce([stuck, gone]);
      vi.mocked(unlink)
        .mockRejectedValueOnce(Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }))
        .mockResolvedValueOnce(undefined);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const count = await deleteExpiredScreenshots();

      expect(count).toBe(1);
      expect(db.delete).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining('stuck.jpg'),
        expect.anything(),
      );
      errSpy.mockRestore();
    });

    it('returns 0 when no expired screenshots exist', async () => {
      mocks.selectLimit.mockResolvedValueOnce([]);

      const count = await deleteExpiredScreenshots();

      expect(count).toBe(0);
      expect(unlink).not.toHaveBeenCalled();
      expect(db.delete).not.toHaveBeenCalled();
    });

    it('continues deleting even if file unlink fails for one record', async () => {
      const expired1 = {
        id: 'expired-1',
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/missing.jpg`,
        expiresAt: new Date(Date.now() - 86400000),
      };
      const expired2 = {
        id: 'expired-2',
        deviceId: TEST_DEVICE_ID,
        orgId: TEST_ORG_ID,
        storageKey: `screenshots/${TEST_ORG_ID}/${TEST_DEVICE_ID}/exists.jpg`,
        expiresAt: new Date(Date.now() - 86400000),
      };

      mocks.selectLimit.mockResolvedValueOnce([expired1, expired2]);
      const enoentErr = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      vi.mocked(unlink)
        .mockRejectedValueOnce(enoentErr)
        .mockResolvedValueOnce(undefined);

      const count = await deleteExpiredScreenshots();

      // Both records should be deleted from DB even if file delete fails with ENOENT
      expect(count).toBe(2);
      expect(db.delete).toHaveBeenCalledTimes(2);
    });
  });
});
