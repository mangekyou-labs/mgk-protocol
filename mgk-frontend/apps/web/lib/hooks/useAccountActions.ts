'use client';

import { useCallback } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { Transaction, TransactionInstruction, SystemProgram, ComputeBudgetProgram, type PublicKey } from '@solana/web3.js';
import * as sdk from '@mgk/sdk';
import { awaitOpenWindow } from '@/lib/batchWindow';
import { withdrawalEligibility } from '@/lib/withdrawalEligibility';
import { config } from '@/lib/config';
import { usePortfolioStore } from '@/lib/stores/usePortfolioStore';
import { clearReferral, readReferral, referralMemo } from '@/lib/referral';
import { useSafeTransaction } from './useSafeTransaction';

// Keep collateral actions locked through confirmation and refresh, even if readiness remounts.
const pendingAccountActions = new Set<string>();

const SOL = 1_000_000_000n;
// Withdraw fails only while a batch is Cleared; this runway keeps approval clear of the next one.
const WITHDRAW_RUNWAY_SLOTS = 10n;
const WITHDRAW_WAIT_MS = 30_000;
export interface AccountActionResult { sig: string }

export function useAccountActions() {
  const { publicKey } = useWallet();
  const { connection } = useConnection();
  const safeSend = useSafeTransaction();

  const execute = useCallback(async (kind: 'init' | 'deposit' | 'withdraw', amount = 0n): Promise<AccountActionResult> => {
    if (!publicKey) throw new Error('Wallet not connected');
    const walletKey = publicKey.toBase58();
    if (pendingAccountActions.has(walletKey)) throw new Error('An account action is already in progress.');
    if (kind !== 'init' && (amount <= 0n || amount > 18446744073709551615n)) throw new Error('Enter a positive SOL amount with at most 9 decimals, within the u64 lamport limit.');
    pendingAccountActions.add(walletKey);
    try {
      const [portfolioPda] = sdk.derivePortfolioPda(publicKey, config.coreProgramId, config.marketContext);
      const [account] = await connection.getMultipleAccountsInfo([portfolioPda], 'confirmed');
      if (account && !account.owner.equals(config.coreProgramId)) throw new Error('Portfolio does not match the deployment manifest.');
      const portfolio = account ? sdk.state.decodePortfolio(new Uint8Array(account.data)) : null;
      if (portfolio && !portfolio.user.equals(publicKey)) throw new Error('Portfolio does not match the connected wallet.');
      const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }));
      const key = (pubkey: PublicKey, writable = false, signer = false) => ({ pubkey, isSigner: signer, isWritable: writable });
      const instruction = (keys: ReturnType<typeof key>[], data: Uint8Array) => new TransactionInstruction({ keys, programId: config.coreProgramId, data: Buffer.from(config.marketSeed ? sdk.wrapInstruction('core',data,config.marketSeed) : data) });
      if (!portfolio) {
        if (kind === 'withdraw') throw new Error('No portfolio to withdraw from.');
        tx.add(instruction([key(publicKey, true, true), key(portfolioPda, true), key(SystemProgram.programId)], sdk.programs.encodeInitPortfolioForUser(publicKey.toBuffer())));
        // Only creation carries the memo, so a retry after the portfolio exists cannot attribute twice.
        const memo = referralMemo(readReferral(), publicKey);
        if (memo) tx.add(memo);
      } else if (kind === 'init') throw new Error('Portfolio already exists. Deposit SOL to add collateral.');
      if (kind === 'deposit') {
        const vault = config.vaultAddress ?? sdk.deriveVaultPda(config.coreProgramId, config.marketContext)[0];
        tx.add(instruction([key(portfolioPda, true), key(publicKey, true, true), key(SystemProgram.programId), key(vault, true)], sdk.programs.encodeDeposit(amount)));
      }
      if (kind === 'withdraw' && portfolio) {
        const registryAddress = config.registryAddress ?? sdk.deriveRegistryPda(config.coreProgramId, config.marketContext)[0];
        const registryAccount = await connection.getAccountInfo(registryAddress, 'confirmed');
        if (registryAccount && !registryAccount.owner.equals(config.coreProgramId)) throw new Error('Registry does not match the deployment manifest.');
        const registry = registryAccount ? sdk.state.decodeRegistry(new Uint8Array(registryAccount.data)) : null;
        let batch: sdk.state.BatchState | null = null;
        if (registry && registry.batchIdCounter > 0n) {
          const batchAddress = sdk.deriveBatchPda(registry.batchIdCounter - 1n, config.coreProgramId, config.marketContext)[0];
          const batchAccount = await connection.getAccountInfo(batchAddress, 'confirmed');
          if (batchAccount && !batchAccount.owner.equals(config.coreProgramId)) throw new Error('Current batch does not match the deployment manifest.');
          batch = batchAccount ? sdk.state.decodeBatch(new Uint8Array(batchAccount.data)) : null;
        }
        const { reason } = withdrawalEligibility({ portfolio, registry, batch, amount });
        if (reason) throw new Error(reason);
        const vault = config.vaultAddress ?? sdk.deriveVaultPda(config.coreProgramId, config.marketContext)[0];
        const keys = [key(portfolioPda, true), key(publicKey, true, true), key(vault, true), key(registryAddress)];
        // Flat portfolios without reservations need no oracle, including during outages.
        if (portfolio.positions.length || portfolio.reservedCollateral > 0n) {
          if (!config.instrumentAddress || !config.oracleAddress) throw new Error('Risk accounts missing from the deployment manifest.');
          keys.push(key(config.instrumentAddress), key(config.oracleAddress));
        }
        tx.add(instruction(keys, sdk.programs.encodeWithdraw(amount)));
      }
      const waitForSettlement = kind === 'withdraw' && portfolio !== null;
      const sig = await safeSend(async () => {
        // A keeper that stopped cranking never opens a window; send anyway and let simulation decide.
        if (waitForSettlement) {
          await awaitOpenWindow({
            connection,
            programId: config.coreProgramId,
            minRunwaySlots: WITHDRAW_RUNWAY_SLOTS,
            timeoutMs: WITHDRAW_WAIT_MS,
          }).catch(() => undefined);
        }
        return tx;
      });
      await sdk.confirmSignature(connection, sig);
      clearReferral();
      await usePortfolioStore.getState().refresh();
      return { sig };
    } finally { pendingAccountActions.delete(walletKey); }
  }, [publicKey, connection, safeSend]);
  const initPortfolio = useCallback(() => execute('init'), [execute]);
  const deposit = useCallback((amount: bigint) => execute('deposit', amount), [execute]);
  const withdraw = useCallback((amount: bigint) => execute('withdraw', amount), [execute]);
  return { initPortfolio, deposit, withdraw, SOL };
}
