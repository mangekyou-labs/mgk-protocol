import { test, expect } from '@playwright/test';

/** The phone project's viewport width (playwright.config.ts); nothing may overflow it. */
const PHONE_WIDTH = 390;
/** Sub-pixel layout rounding allowed when comparing element edges. */
const EDGE_TOLERANCE = 0.5;

test.describe('Trade page on a 390px phone', () => {
  test('market header items do not clip', async ({ page }) => {
    await page.goto('/trade');
    const header = page.getByTestId('market-header');
    await expect(header).toBeVisible();
    const h = (await header.boundingBox())!;
    for (const id of ['market-selector', 'stat-oracle', 'stat-mark', 'stat-collecting', 'stat-funding']) {
      const b = (await page.getByTestId(id).boundingBox())!;
      expect(b.y, id).toBeGreaterThanOrEqual(h.y);
      expect(b.y + b.height, id).toBeLessThanOrEqual(h.y + h.height + EDGE_TOLERANCE);
      expect(b.x + b.width, id).toBeLessThanOrEqual(PHONE_WIDTH);
    }
    expect(await header.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  });
});
