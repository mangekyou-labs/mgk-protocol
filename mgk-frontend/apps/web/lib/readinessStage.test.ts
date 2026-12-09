import { expect, it } from 'vitest';
import type * as sdk from '@mgk/sdk';
import { readinessStage } from './readinessStage';

const funded = { walletLamports: 1n, lowFeeBalance: false, signingBlockedReason: null };
const portfolio = { equity: 1n } as sdk.state.PortfolioState;

it('maps connection, funding and collateral to the readiness stage', () => {
  expect(readinessStage({ connected: false, funding: funded, portfolio, error: null })).toBe('connect');
  expect(readinessStage({ connected: true, funding: funded, portfolio: null, error: null })).toBe('deposit');
  expect(readinessStage({ connected: true, funding: { ...funded, lowFeeBalance: true }, portfolio, error: null })).toBe('deposit');
  expect(readinessStage({ connected: true, funding: { ...funded, walletLamports: null }, portfolio, error: null })).toBe('deposit');
  expect(readinessStage({ connected: true, funding: funded, portfolio, error: 'rpc' })).toBe('deposit');
  expect(readinessStage({ connected: true, funding: funded, portfolio, error: null })).toBe('trade');
});
