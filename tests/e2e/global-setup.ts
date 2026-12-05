import { chromium } from '@playwright/test';

/** Warms the Vite dev server so dependency pre-bundling reloads don't land inside the first test. */
export default async function globalSetup(): Promise<void> {
  const browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage();
  for (let i = 0; i < 2; i++) {
    await page.goto('http://localhost:5173/', { waitUntil: 'networkidle' });
    await page.waitForTimeout(1500);
  }
  await browser.close();
}
