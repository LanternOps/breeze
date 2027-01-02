import { fireEvent, screen } from '@testing-library/react';
import { vi } from 'vitest';

/** A response as `fetchWithAuth` gives it. Its body can be read once per call, as often as asked. */
export function answer(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Opens a tab of the page. jsdom has no widths, so the strip keeps most tabs behind "More". */
export function openTab(id: 'connections' | 'configs' | 'jobs' | 'items'): void {
  if (!screen.queryByTestId(`c2c-tab-${id}`)) fireEvent.click(screen.getByTestId('c2c-tab-more'));
  fireEvent.click(screen.getByTestId(`c2c-tab-${id}`));
}

/** The parameters of an items request. */
export const itemParams = (url: string): URLSearchParams => new URLSearchParams(url.split('?')[1] ?? '');

export const CONNECTION = {
  id: 'conn-1',
  provider: 'microsoft_365',
  authMethod: 'platform_app',
  displayName: 'Head office mail',
  tenantId: '11111111-1111-4111-8111-111111111111',
  status: 'active',
  lastSyncAt: null,
  createdAt: '2026-03-29T00:00:00.000Z',
};

export const CONFIG = {
  id: 'cfg-1',
  connectionId: 'conn-1',
  name: 'Nightly mail',
  backupScope: 'mail',
  targetUsers: ['ann@example.com'],
  storageConfigId: null,
  schedule: { frequency: 'daily', time: '02:00' },
  retention: { keepDays: 90, keepVersions: 5 },
  isActive: true,
  createdAt: '2026-03-29T00:00:00.000Z',
};

export const JOB = {
  id: 'job-1111-2222',
  configId: 'cfg-1',
  status: 'completed',
  startedAt: '2026-03-29T00:00:00.000Z',
  completedAt: '2026-03-29T00:05:00.000Z',
  itemsProcessed: 3,
  itemsNew: 1,
  bytesTransferred: 1024,
  errorLog: null as string | null,
};

export const item = (id: string, subjectOrName = `Item ${id}`) => ({
  id,
  itemType: 'email',
  userEmail: 'ann@example.com',
  subjectOrName,
  parentPath: 'Inbox',
  sizeBytes: 2048,
  itemDate: '2026-03-28T00:00:00.000Z',
});

// jsdom has no widths, so a list draws its table and its phone cards at once: every text of a row stands twice.
/** A text of a row, once the list has it. The table comes first. */
export const findCell = async (text: string | RegExp): Promise<HTMLElement> => (await screen.findAllByText(text))[0]!;
export const getCell = (text: string | RegExp): HTMLElement => screen.getAllByText(text)[0]!;
