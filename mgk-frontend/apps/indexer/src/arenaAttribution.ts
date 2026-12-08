import { PublicKey, type VersionedTransactionResponse } from '@solana/web3.js';
import { derivePortfolioPda, deriveRegistryPda, instructions } from '@mgk/sdk';
import type { coreInvocations } from './coreInvocations.js';

export interface PortfolioCreation {
  wallet: string;
  portfolio: string;
  slot: number;
  blockTime: number | null;
  signature: string;
  referrer: string | null;
}

export interface Liquidation {
  victimPortfolio: string;
  recipientPortfolio: string;
  slot: number;
  blockTime: number;
  signature: string;
  invocationIndex: number;
}

export interface ArenaAttribution {
  portfolioCreations: PortfolioCreation[];
  liquidations: Liquidation[];
}

const memoPrograms = new Set([
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo',
]);

export function decodeArenaAttribution(
  invocations: ReturnType<typeof coreInvocations>, message: VersionedTransactionResponse['transaction']['message'],
  core: PublicKey, marketSeed: string | null | undefined, slot: number, blockTime: number | null, signature: string,
  attribution: ArenaAttribution,
): void {
  let referralMemos: PublicKey[] | undefined;
  for (const ix of invocations) {
    const disc = ix.data[0];
    if (disc === instructions.core.LiquidateUser.disc) {
      const victim = ix.keys.get(ix.accountKeyIndexes[0]!);
      const registry = ix.keys.get(ix.accountKeyIndexes[1]!);
      const recipient = ix.keys.get(ix.accountKeyIndexes[4]!);
      if (!victim || !registry || !recipient || victim.equals(recipient)) throw new Error('Invalid liquidation accounts');
      if (!registry.equals(deriveRegistryPda(core, { marketSeed })[0])) continue;
      if (blockTime === null) throw new Error('Liquidation block time unavailable');
      attribution.liquidations.push({ victimPortfolio: victim.toBase58(), recipientPortfolio: recipient.toBase58(),
        slot, blockTime, signature, invocationIndex: ix.invocationIndex });
      continue;
    }

    const isStandardInit = disc === instructions.core.InitPortfolio.disc;
    if (!isStandardInit && disc !== instructions.core.InitPortfolioForUser.disc) continue;
    if (ix.data.length < (isStandardInit ? 34 : 33) || ix.accountKeyIndexes.length < 2) continue;
    const owner = new PublicKey(ix.data.subarray(1, 33));
    const portfolio = ix.keys.get(ix.accountKeyIndexes[isStandardInit ? 0 : 1]!);
    if (!portfolio?.equals(derivePortfolioPda(owner, core, { marketSeed })[0])) continue;
    // InitPortfolio also succeeds against an already initialized account.
    if (isStandardInit) {
      if (ix.logs.includes('Program log: Portfolio already initialized for user')) continue;
      if (!ix.logs.includes('Program log: Portfolio initialized')) throw new Error('Portfolio initialization outcome unavailable');
    }

    // A keeper can initialize on behalf of a wallet. Only a transaction signed by
    // the wallet can attach its referral.
    const ownerSigned = message.staticAccountKeys.some((key, index) => key.equals(owner) && message.isAccountSigner(index));
    let referrer: string | null = null;
    if (ownerSigned) {
      referralMemos ??= message.compiledInstructions.flatMap(memo => {
        const program = ix.keys.get(memo.programIdIndex);
        if (!program || !memoPrograms.has(program.toBase58())) return [];
        const match = /^mgk-ref:([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(Buffer.from(memo.data).toString('utf8'));
        if (!match || match[0].length !== memo.data.length) return [];
        try { return [new PublicKey(match[1]!)]; } catch { return []; }
      });
      referrer = referralMemos.find(key => !key.equals(owner))?.toBase58() ?? null;
    }
    attribution.portfolioCreations.push({ wallet: owner.toBase58(), portfolio: portfolio.toBase58(), slot, blockTime, signature, referrer });
  }
}
