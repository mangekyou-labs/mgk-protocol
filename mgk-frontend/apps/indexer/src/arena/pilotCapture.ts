import { PublicKey, type VersionedTransactionResponse } from '@solana/web3.js';
import { deriveBookPda, derivePortfolioPda, deriveRegistryPda, instructions } from '@mgk/sdk';
import { committedInvocations, type coreInvocations } from '../coreInvocations.js';

export interface PilotBook {
  market: string;
  book: PublicKey;
  core: PublicKey;
  matcher: PublicKey;
  marketSeed?: string | null;
}

export function pilotBook(core: PublicKey, matcher: PublicKey, marketSeed?: string | null): PilotBook {
  return {
    market: deriveRegistryPda(core, { marketSeed })[0].toBase58(),
    book: deriveBookPda(0, matcher, { coreProgramId: core, marketSeed })[0],
    core, matcher, marketSeed,
  };
}

export interface PilotBookEvent {
  slot: number;
  blockTime: number | null;
  signature: string;
  market: string;
  book: string;
  position: number;
  kind: 'checkpoint' | 'allocation' | 'unverified';
  wallet: string | null;
  portfolio: string | null;
  acceptanceIndex: number | null;
}

export interface PilotSettlement {
  slot: number;
  blockTime: number | null;
  signature: string;
  batchId: string;
  fillCount: number;
}

export interface PilotCapture {
  events: PilotBookEvent[];
  settlements: PilotSettlement[];
  times: Map<number, number>;
}

const account = (ix: ReturnType<typeof coreInvocations>[number], position: number) =>
  ix.keys.get(ix.accountKeyIndexes[position]!);

/** Capture all insertions on the demo book, including allocations outside the pilot. */
export function capturePilotOrders(
  target: PilotBook, tx: VersionedTransactionResponse, signature: string, core: ReturnType<typeof coreInvocations>,
  events: PilotBookEvent[],
): void {
  const { message } = tx.transaction;
  const meta = tx.meta!;
  const keys = message.version === 0 ? message.getAccountKeys({ accountKeysFromLookups: meta.loadedAddresses }) : message.getAccountKeys();
  if (!keys.keySegments().some(segment => segment.some(key => key.equals(target.book)))) return;

  const common = {
    slot: tx.slot, signature, blockTime: tx.blockTime ?? null, market: target.market, book: target.book.toBase58(),
  };
  const posts = new Map(core.filter(ix => ix.data[0] === instructions.core.PostOrder.disc &&
    account(ix, 4)?.equals(target.book)).map(ix => [ix.frameIndex, ix]));
  const uncovered = (position: number) => events.push({
    ...common, position, kind: 'unverified', wallet: null, portfolio: null, acceptanceIndex: null,
  });

  try {
    // Execution order is the log frame order, not the flattened instruction list.
    const matcherCalls = committedInvocations(message, meta, target.matcher, 'matcher', target.marketSeed)
      .sort((a, b) => a.frameIndex - b.frameIndex);
    for (const ix of matcherCalls) {
      const position = ix.invocationIndex;
      switch (ix.data[0]) {
        case instructions.matcher.InitializeBook.disc: {
          if (!account(ix, 1)?.equals(target.book)) break;
          // The creation receipt follows System CreateAccount. Growth and
          // repeated initialization of a stamped book leave the counter alone.
          if (ix.logs.includes('Program log: InitializeBook: book PDA created')) {
            events.push({ ...common, position, kind: 'checkpoint', wallet: null, portfolio: null, acceptanceIndex: null });
          }
          break;
        }
        case instructions.matcher.PlaceResting.disc: {
          if (!account(ix, 2)?.equals(target.book)) break;
          const wallet = account(ix, 1);
          // Without the matcher's insertion receipt the book counter did not advance.
          if (!wallet || account(ix, 0)?.toBase58() !== target.market || !ix.logs.includes('Program log: PlaceResting: order placed')) {
            uncovered(position);
            break;
          }
          const post = ix.parentFrameIndex === undefined ? undefined : posts.get(ix.parentFrameIndex);
          const portfolio = post && account(post, 0);
          if (post && (!account(post, 1)?.equals(wallet) || !portfolio?.equals(
            derivePortfolioPda(wallet, target.core, { marketSeed: target.marketSeed })[0]))) {
            uncovered(position);
          }
          if (post) posts.delete(post.frameIndex);
          events.push({ ...common, position, kind: 'allocation', wallet: wallet.toBase58(),
            portfolio: portfolio?.toBase58() ?? null, acceptanceIndex: post?.invocationIndex ?? null });
          break;
        }
        case instructions.matcher.CancelResting.disc:
        case instructions.matcher.ModifyResting.disc:
        case instructions.matcher.CancelAll.disc:
        case instructions.matcher.DfbaClear.disc:
        case instructions.matcher.ConsumeResults.disc:
        case instructions.matcher.CancelSettledOrders.disc:
        case instructions.matcher.CloseResults.disc:
          break;
        default:
          // Includes retired CLOB instructions if they ever appear in the retained history.
          if (ix.accountKeyIndexes.some(index => keys.get(index)?.equals(target.book))) uncovered(position);
      }
    }
  } catch {
    uncovered(-1);
  }
  for (const post of posts.values()) {
    // Keep the confirmed acceptance even when its allocation cannot be proven.
    events.push({ ...common, position: post.invocationIndex, kind: 'unverified',
      wallet: account(post, 1)?.toBase58() ?? null, portfolio: account(post, 0)?.toBase58() ?? null,
      acceptanceIndex: post.invocationIndex });
  }
}
