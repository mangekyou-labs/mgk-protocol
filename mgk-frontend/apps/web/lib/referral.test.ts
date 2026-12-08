import { PublicKey } from '@solana/web3.js';
import { beforeEach, expect, it } from 'vitest';
import { captureReferral, readReferral } from './referral';

const wallet = new PublicKey(new Uint8Array(32).fill(7)).toBase58();
beforeEach(() => localStorage.clear());

it('keeps the first valid ?ref= wallet and ignores invalid values', () => {
  captureReferral('?ref=not-a-wallet');
  expect(readReferral()).toBeNull();
  captureReferral(`?utm=x&ref=${wallet}`);
  captureReferral(`?ref=${new PublicKey(new Uint8Array(32).fill(8)).toBase58()}`);
  expect(readReferral()).toBe(wallet);
});
