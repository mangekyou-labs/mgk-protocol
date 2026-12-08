import { test, expect } from '@playwright/test';

const shot = process.env.QA_SHOT ?? 'after';

test.describe('Trade page on a 390px phone', () => {
  test('the reference chart fills its section', async ({ page }) => {
    await page.goto('/trade');
    const section = page.getByTestId('chart-section');
    const iframe = page.getByTestId('tradingview-widget').locator('iframe');
    await expect(iframe).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(2_000);
    await page.screenshot({ path: `/tmp/qa127/${shot}-trade-mobile.png` });

    // The section also holds a ~30px "Reference price" label above the chart.
    const gap = async () => {
      const s = (await section.boundingBox())!;
      const f = (await iframe.boundingBox())!;
      return { width: s.width - f.width, height: s.height - f.height - 30 };
    };
    await expect.poll(async () => (await gap()).width).toBeLessThanOrEqual(2);
    await expect.poll(async () => (await gap()).height).toBeLessThanOrEqual(4);

    // Orientation change: the chart follows the new width.
    await page.setViewportSize({ width: 844, height: 390 });
    await expect.poll(async () => (await gap()).width, { timeout: 8_000 }).toBeLessThanOrEqual(2);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(async () => (await gap()).width, { timeout: 8_000 }).toBeLessThanOrEqual(2);
  });

  test('market header items do not clip', async ({ page }) => {
    await page.goto('/trade');
    const header = page.getByTestId('market-header');
    await expect(header).toBeVisible();
    const h = (await header.boundingBox())!;
    for (const id of ['market-selector', 'stat-oracle', 'stat-mark', 'stat-collecting', 'stat-funding']) {
      const b = (await page.getByTestId(id).boundingBox())!;
      expect(b.y, id).toBeGreaterThanOrEqual(h.y);
      expect(b.y + b.height, id).toBeLessThanOrEqual(h.y + h.height + 0.5);
      expect(b.x + b.width, id).toBeLessThanOrEqual(390);
    }
    expect(await header.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  });
});
