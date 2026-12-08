import type { FastifyInstance } from 'fastify';
import type { Store } from '../store.js';
import type { SyncerRuntimeHealth } from '../syncer.js';

export async function arenaCoverageRoutes(
  app: FastifyInstance, store: Store, getRuntimeHealth: () => SyncerRuntimeHealth,
): Promise<void> {
  app.get('/api/arena/coverage', async () => {
    const {capturedFromSlot, gaps} = store.fillHistory.getCoverage();
    const {processedThroughSlot, lastSyncError: replayError} = store.getSyncState();
    const {rpcSlot: replayHeadSlot, rpcReachable, verifiedReplayHeadSlot = null} = getRuntimeHealth();
    const replayVerified = replayHeadSlot !== null && verifiedReplayHeadSlot !== null && verifiedReplayHeadSlot >= replayHeadSlot;
    const hasPermanentGap = gaps.some(gap => gap.status === 'permanent');
    const caughtUp = replayVerified && replayError === null && rpcReachable === true;
    const complete = capturedFromSlot !== null && caughtUp && gaps.length === 0;
    const attribution = store.getAttributionCapture();
    const {unmatchedPortfolios} = store.getWalletAttributionCoverage();
    const attributionCoversFills = attribution !== null && capturedFromSlot !== null && processedThroughSlot !== null
      && attribution.capturedFromSlot <= capturedFromSlot && attribution.capturedThroughSlot >= processedThroughSlot;
    return {
      status: hasPermanentGap ? 'incomplete' : complete ? 'verified' : 'recoverable',
      capturedFromSlot,
      processedThroughSlot,
      replayHeadSlot,
      verifiedReplayHeadSlot,
      replayError,
      gaps,
      attribution: {
        status: unmatchedPortfolios.length ? 'incomplete' : caughtUp && attributionCoversFills ? 'verified' : 'recoverable',
        capturedFromSlot: attribution?.capturedFromSlot ?? null,
        capturedThroughSlot: attribution?.capturedThroughSlot ?? null,
        unmatchedPortfolios,
      },
    };
  });
}
