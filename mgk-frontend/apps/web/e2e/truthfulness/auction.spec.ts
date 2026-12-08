import type { WebSocketRoute } from '@playwright/test';
import { test, expect } from './fixture';

test('trade renders the live auction and keeps its information on a reduced-motion phone', async ({ page, market, evidence }) => {
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket('**/ws', socket => sockets.push(socket));
  const collection = {
    batchId: '7', phase: 0, slot: 100, commitDeadlineSlot: 220,
    collectionWindowSlots: 120, totalCommitments: 2,
  };
  await page.route('**/api/batch/current', route => route.fulfill({
    json: { ...collection, ts: Date.now() },
  }));

  let settled = false;
  await page.route('**/api/users/**/fills?*', route => route.fulfill({
    json: { fills: settled ? [
      { slot: 224, batch_id: 7, instrument_id: 0, taker_side: 1, price: 149_000_000, qty: 20,
        role: 'maker', tx_signature: 'controlled-settlement', fill_index: 0, ts_estimate: 42 },
      { slot: 224, batch_id: 7, instrument_id: 0, taker_side: 0, price: 151_000_000, qty: 45,
        role: 'taker', tx_signature: 'controlled-settlement', fill_index: 1, ts_estimate: 42 },
    ] : [] },
  }));

  await page.goto('/trade');
  const auction = page.getByRole('region', { name: 'Batch auction' });
  const timer = auction.getByRole('timer');
  await expect(auction).toHaveAttribute('data-layout', 'expanded');
  await expect(timer).toBeVisible();
  const ringWidth = (await timer.boundingBox())!.width;
  const ringTransition = () => timer.evaluate(element => getComputedStyle(element).transitionDuration);
  expect(await ringTransition()).toBe('0.3s');
  await expect.poll(() => sockets.length).toBe(1);

  // Use the regular funded trade form and the shared book read.
  const account = page.getByTestId('account-actions-summary');
  if ((await account.getAttribute('aria-expanded')) === 'false') await account.click();
  await page.getByTestId('account-actions-amount').fill('1');
  await page.getByTestId('account-actions-deposit').click();
  await page.getByLabel('Price (USD)', { exact: true }).fill('100');
  await page.getByLabel('Size (SOL)', { exact: true }).fill('0.1');
  await page.getByTestId('order-form-submit').click();
  await expect(auction.getByText('You', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(auction).toHaveAttribute('data-layout', 'compact');
  await expect(timer).toBeVisible();
  expect((await timer.boundingBox())!.width).toBeLessThan(ringWidth);
  expect(await ringTransition()).toBe('0s');
  await evidence('auction-collection-compact');

  const publish = (payload: object) => sockets.at(-1)!.send(JSON.stringify({
    type: 'batch', data: { ...payload, ts: Date.now() },
  }));
  publish({ ...collection, slot: 221 });
  await expect(auction.getByText('Waiting for keeper')).toBeVisible();
  await expect(timer).toHaveCount(0);
  publish({ batchId: '7', phase: 1, slot: 222 });
  await expect(auction.getByRole('status')).toContainText('Closed');
  publish({ batchId: '7', phase: 2, slot: 223 });
  await expect(auction.getByText('Matching orders')).toBeVisible();

  publish({
    batchId: '7', phase: 4, slot: 224, clearingPrice: '150000000',
    bidClearingPrice: '149000000', matchedBidQty: '20',
    askClearingPrice: '151000000', matchedAskQty: '45',
  });
  await expect(auction.getByText('$149.00')).toBeVisible();
  await expect(auction.getByText('$151.00')).toBeVisible();
  await expect(auction.getByText('$150.00')).toHaveCount(0);
  expect(await auction.locator('dl').evaluate(element => getComputedStyle(element).animationName)).toBe('none');
  await evidence('auction-cleared-compact');

  publish({ batchId: '7', phase: 3, slot: 225, bidClearingPrice: '149000000', matchedBidQty: '20',
    askClearingPrice: '151000000', matchedAskQty: '45' });
  await expect(auction.getByText('Settlement complete')).toBeVisible();
  publish({ ...collection, batchId: '8', slot: 226, commitDeadlineSlot: 346 });
  await expect(timer).toBeVisible();
  await expect(auction.getByText('Batch #7 clearing prices')).toBeVisible();

  publish({
    batchId: '8', phase: 4, slot: 347, clearingPrice: '150000000',
    bidClearingPrice: '149000000', matchedBidQty: '20',
    askClearingPrice: '151000000', matchedAskQty: '0',
  });
  await expect(auction.getByText('Batch #8 clearing prices')).toBeVisible();
  await expect(auction.getByText('$149.00')).toBeVisible();
  await expect(auction.getByText('$151.00')).toHaveCount(0);

  publish({ batchId: '9', phase: 3, slot: 348, clearingPrice: '150000000' });
  await expect(auction.getByText('Batch #9 clearing prices')).toBeVisible();
  await expect(auction.locator('dd')).toHaveText(['—', '—']);

  market.settle();
  settled = true;
  await expect(page.getByText('Fill settled · Batch #7', { exact: true })).toHaveCount(2);
  await expect(page.getByText('Bid auction · $149.00')).toBeVisible();
  await expect(page.getByText('Ask auction · $151.00')).toBeVisible();
});
