import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { skipOnboardingTour } from '../helpers/onboardingTour';
import { BrowserDesktopPage } from '../pages/BrowserDesktopPage';

/**
 * Remote desktop in a browser tab, up to the point where a device would answer.
 * Not part of CI: `pnpm wt-stack test -- tests/remote-desktop-browser.spec.ts`.
 *
 * The flag and the browser's video support are both set here, so the result does
 * not depend on the stack's environment or on how Chromium was built. Streaming
 * needs a device and stays a manual check.
 */
const DEVICE = 'e65460f3-413c-4599-a9a6-90ee71bbc4ff';
const SESSION = '0b7d5c1e-3f7a-4b0e-9a53-6b1f2f0c7d11';
const CODE = 'e2e-connect-code-never-in-a-url';
const TOKEN = 'e2e-viewer-token-never-in-a-url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const offer = (name: string) =>
  readFileSync(path.resolve(directory, '../../apps/web/src/lib/remoteDesktop/__fixtures__', name), 'utf8');

const SESSION_CALL = /\/remote\/sessions|\/desktop-connect-code|\/connect\/exchange/;

async function setFlag(page: Page, browserDesktop: boolean) {
  await page.route(/\/api\/v1\/config(?:\?|$)/, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, features: { ...body.features, browserDesktop } } });
  });
}

async function setVideoSupport(page: Page, sdp: string, mimeType: string) {
  await page.addInitScript(([text, codec]) => {
    RTCRtpReceiver.getCapabilities = () => ({ codecs: [{ mimeType: codec!, clockRate: 90_000 }], headerExtensions: [] });
    RTCPeerConnection.prototype.createOffer = async () => ({ type: 'offer', sdp: text! }) as never;
  }, [sdp, mimeType]);
}

/** Every address the page asks for. */
function watch(page: Page): string[] {
  const urls: string[] = [];
  page.on('request', (request) => urls.push(request.url()));
  return urls;
}

test.beforeEach(({ authedPage }) => skipOnboardingTour(authedPage));

test('flag off: says so and asks for no session', async ({ authedPage: page }) => {
  const urls = watch(page);
  await setFlag(page, false);
  const desktop = new BrowserDesktopPage(page);
  await desktop.goto(DEVICE);
  await expect(desktop.state('disabled')).toBeVisible();
  expect(urls.filter((url) => SESSION_CALL.test(url))).toEqual([]);
});

test('a browser without H.264 gets the reason and asks for no session', async ({ authedPage: page }) => {
  const urls = watch(page);
  await setFlag(page, true);
  await setVideoSupport(page, offer('offer-firefox-no-h264.sdp'), 'video/VP8');
  const desktop = new BrowserDesktopPage(page);
  await desktop.goto(DEVICE);
  await expect(desktop.state('unsupported')).toHaveAttribute('data-variant', 'no-h264');
  expect(urls.filter((url) => SESSION_CALL.test(url))).toEqual([]);
});

test('waits for the click, then keeps the code and the token out of every address', async ({ authedPage: page }) => {
  const urls = watch(page);
  await setFlag(page, true);
  await setVideoSupport(page, offer('offer-chromium-h264.sdp'), 'video/H264');
  await page.route(/\/remote\/sessions(?:\?|$)/, (route) => route.fulfill({ status: 201, json: { id: SESSION } }));
  await page.route(/\/desktop-connect-code(?:\?|$)/, (route) => route.fulfill({ json: { code: CODE } }));
  await page.route(/\/connect\/exchange$/, (route) =>
    route.fulfill({ json: { accessToken: TOKEN, expiresInSeconds: 900, hostname: 'E2E-PC', osType: 'windows' } }));

  const desktop = new BrowserDesktopPage(page);
  await desktop.goto(DEVICE);
  await expect(desktop.state('ready')).toBeVisible();
  expect(urls.filter((url) => SESSION_CALL.test(url))).toEqual([]);

  const exchanged = page.waitForRequest(/\/connect\/exchange$/);
  await desktop.connect().click();
  expect((await exchanged).postDataJSON()).toEqual({ sessionId: SESSION, code: CODE });
  await expect(desktop.state('connected')).toBeVisible();
  expect(urls.filter((url) => url.includes(CODE) || url.includes(TOKEN))).toEqual([]);
  expect(page.url()).not.toContain(CODE);
});

test('a refused session is explained, and Connect again starts a new one', async ({ authedPage: page }) => {
  await setFlag(page, true);
  await setVideoSupport(page, offer('offer-chromium-h264.sdp'), 'video/H264');
  let created = 0;
  await page.route(/\/remote\/sessions(?:\?|$)/, (route) => {
    created += 1;
    return route.fulfill({ status: 400, json: { error: 'Device is not online', deviceStatus: 'offline' } });
  });
  const desktop = new BrowserDesktopPage(page);
  await desktop.goto(DEVICE);
  await desktop.connect().click();
  await expect(desktop.state('ended')).toHaveAttribute('data-reason', 'failed');
  await expect(async () => {
    await desktop.connectAgain().click();
    expect(created).toBe(2);
  }).toPass();
});
