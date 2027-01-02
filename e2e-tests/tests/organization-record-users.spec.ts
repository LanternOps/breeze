import type { APIRequestContext, Page, Request } from '@playwright/test';
import { test, expect } from '../fixtures';
import { clearRefreshState } from '../test-helpers';
import { OrganizationRecordPage } from '../pages/OrganizationRecordPage';
import { skipProductTour } from '../helpers/productTour';

/**
 * The organization record's Users tab (#12683): a full-partner member invites,
 * changes and removes a member of a customer organization.
 *
 * The seeded admin is a full-partner member. The organization and its member
 * are created here, and one serial test shares one login, for the reasons in
 * `organization-record.spec.ts`. The refusals are covered by component tests:
 * they need a second account in a state no seed provides.
 */
test.describe.configure({ mode: 'serial' });
test.beforeEach(clearRefreshState);
test.beforeEach(({ authedPage }) => skipProductTour(authedPage));

/** Recover the access token the app itself is using (see multi-currency.spec.ts
 *  for why: the durable credential is an httpOnly refresh cookie, and minting a
 *  fresh token here would rotate it and revoke the page's own session mid-test). */
async function readAccessToken(page: Page): Promise<string> {
  let token: string | null = null;
  const onRequest = (req: Request) => {
    if (token) return;
    const header = req.headers()['authorization'];
    if (header?.startsWith('Bearer ') && req.url().includes('/api/v1/')) token = header.slice(7);
  };
  page.on('request', onRequest);
  try {
    await page.goto('/');
    await expect.poll(() => token, {
      message: 'an authenticated /api/v1 request from the app',
      timeout: 30_000,
    }).toBeTruthy();
  } finally {
    page.off('request', onRequest);
  }
  return token!;
}

async function apiJson<T>(
  request: APIRequestContext, token: string, method: 'get' | 'post' | 'patch',
  path: string, data?: unknown,
): Promise<T> {
  const res = await request[method](path, {
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(data === undefined ? {} : { data }),
  });
  expect(res.ok(), `${method.toUpperCase()} ${path} → ${res.status()} ${await res.text()}`).toBeTruthy();
  return (await res.json()) as T;
}

type Member = { id: string; email: string; roleId: string };

test.describe('organization record: users', () => {
  test('invite, resend, change role and remove a member', async ({ authedPage: page }, testInfo) => {
    test.setTimeout(120_000);
    const record = new OrganizationRecordPage(page);
    const token = await readAccessToken(page);
    const stamp = `${Date.now()}-${testInfo.retry}`;
    const org = await apiJson<{ id: string }>(page.request, token, 'post', '/api/v1/orgs/organizations', {
      name: `E2E Members ${stamp}`,
      slug: `e2e-members-${stamp}`,
    });
    const roles = await apiJson<{ data: { id: string; scope: string }[] }>(page.request, token, 'get', `/api/v1/roles?orgId=${org.id}`);
    const [first, second] = roles.data.filter((role) => role.scope === 'organization');
    const email = `member-${stamp}@example.com`;
    const members = async () =>
      (await apiJson<{ data: Member[] }>(page.request, token, 'get', `/api/v1/orgs/${org.id}/users`)).data;
    let userId = '';

    await test.step('1. #users opens the tab, and an invited person appears in its list', async () => {
      await record.goto(org.id, '#users');
      await expect(record.usersTab()).toBeVisible();
      await record.inviteUser({ name: 'E2E Member', email, roleId: first.id });
      await expect(record.inviteForm()).toHaveCount(0);
      await record.dismissInviteToast();
      await expect.poll(async () => (await members()).map((m) => m.email)).toEqual([email]);
      userId = (await members())[0].id;
      await expect(record.userMenu(userId)).toBeVisible();
    });

    await test.step('2. the same person cannot be invited twice, and the form says so', async () => {
      await record.inviteUser({ name: 'E2E Member', email, roleId: first.id });
      await expect(record.inviteError()).toBeVisible();
      await page.getByTestId('invite-cancel').click();
    });

    await test.step('3. the invite is sent again', async () => {
      const resent = page.waitForResponse((res) => res.url().includes(`/users/${userId}/resend-invite`));
      await record.pickFromUserMenu('resend-invite', userId);
      expect((await resent).ok()).toBe(true);
      await record.dismissInviteToast();
    });

    await test.step('4. the member gets another role', async () => {
      await record.userEdit(userId).click();
      await page.getByTestId('org-member-role-select').selectOption(second.id);
      await page.getByTestId('org-member-role-submit').click();
      await expect(page.getByTestId('org-member-role-dialog')).toHaveCount(0);
      expect((await members())[0].roleId).toBe(second.id);
    });

    await test.step('5. the member is removed', async () => {
      await record.pickFromUserMenu('remove', userId);
      await page.getByTestId('org-member-remove-confirm').click();
      await expect(page.getByTestId('org-users-empty')).toBeVisible();
      expect(await members()).toEqual([]);
    });
  });
});
