import { test, expect } from '@playwright/test';

const PREVIEW = 'http://localhost:4173';

test('production build installs a service worker and loads the app shell offline', async ({ page, context }) => {
  await page.goto(PREVIEW + '/');
  await expect(page.locator('.toolbar')).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r?.active?.state ?? 'none')), { timeout: 20_000 })
    .toBe('activated');
  // Let workbox finish precaching.
  await expect
    .poll(() => page.evaluate(async () => (await caches.keys()).length), { timeout: 20_000 })
    .toBeGreaterThan(0);
  await page.waitForTimeout(500);

  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('.toolbar')).toBeVisible();
  await expect(page.locator('#timeline')).toBeVisible();
  const manifest = await page.evaluate(async () => {
    const link = document.querySelector('link[rel="manifest"]') as HTMLLinkElement;
    const r = await fetch(link.href);
    return r.ok ? r.json() : null;
  });
  expect(manifest?.name).toBe('Local Video Editor');
  await context.setOffline(false);
});
