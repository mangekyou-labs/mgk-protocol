/** Unit and time constants shared by every Arena scoring module. */

export const DAY = 86_400;
export const WEEK = 7 * DAY;

/** Fill prices and quantities are fixed-point with six decimals. */
export const FILL_UNIT = 1e6;
/** Price times quantity carries both scales. */
export const RAW_PER_USD = FILL_UNIT ** 2;

/** Convert a raw price-times-quantity sum to USD. */
export const rawToUsd = (raw: bigint) => Number(raw) / RAW_PER_USD;
