export function formatAuctionPrice(price: bigint): string {
  const whole = (price / 1_000_000n).toLocaleString('en-US');
  const fraction = (price % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '').padEnd(2, '0');
  return `$${whole}.${fraction}`;
}
