import type { Database } from 'better-sqlite3';
import type { PilotBookEvent } from './pilotCapture.js';

export const PILOT_SCHEMA = `
CREATE TABLE IF NOT EXISTS arena_pilot_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  signature TEXT NOT NULL,
  position INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('checkpoint', 'allocation', 'unverified')),
  slot INTEGER NOT NULL,
  block_time INTEGER,
  market TEXT NOT NULL,
  book TEXT NOT NULL,
  wallet TEXT,
  portfolio TEXT,
  acceptance_index INTEGER,
  UNIQUE (signature, position, kind)
);
CREATE TABLE IF NOT EXISTS arena_pilot_progress (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  observed_through_time INTEGER NOT NULL
);
`;

/**
 * Book events are stored in replay order (the canonical execution order for the
 * book), in the same SQLite transaction as the replay cursor. The book counter is
 * not stored separately: it is the count of allocations after the checkpoint, so it
 * cannot drift from the mappings.
 */
export function createPilotStore(db: Database) {
  db.exec(PILOT_SCHEMA);
  const insert = db.prepare(`
    INSERT INTO arena_pilot_events (signature, position, kind, slot, block_time, market, book, wallet, portfolio, acceptance_index)
    VALUES (@signature, @position, @kind, @slot, @blockTime, @market, @book, @wallet, @portfolio, @acceptanceIndex)
    ON CONFLICT (signature, position, kind) DO NOTHING
  `);
  const progress = db.prepare(`
    INSERT INTO arena_pilot_progress (id, observed_through_time) VALUES (1, ?)
    ON CONFLICT (id) DO UPDATE SET observed_through_time = MAX(observed_through_time, excluded.observed_through_time)
  `);
  const events = db.prepare(`
    SELECT signature, position, kind, slot, block_time AS blockTime, market, book, wallet, portfolio,
      acceptance_index AS acceptanceIndex FROM arena_pilot_events ORDER BY seq
  `);
  const eventsAfter = db.prepare(`
    SELECT seq, signature, position, kind, slot, block_time AS blockTime, market, book, wallet, portfolio,
      acceptance_index AS acceptanceIndex FROM arena_pilot_events WHERE seq > ? ORDER BY seq
  `);
  const observed = db.prepare('SELECT observed_through_time AS t FROM arena_pilot_progress WHERE id = 1');
  return {
    record(batch: PilotBookEvent[], observedThroughTime: number | null) {
      for (const event of batch) insert.run(event);
      if (observedThroughTime !== null) progress.run(observedThroughTime);
    },
    events: () => events.all() as PilotBookEvent[],
    /** Events recorded after `seq`, for readers that follow the log incrementally. */
    eventsAfter: (seq: number) => eventsAfter.all(seq) as (PilotBookEvent & { seq: number })[],
    observedThroughTime: () => (observed.get() as { t: number } | undefined)?.t ?? null,
  };
}

export type PilotStore = ReturnType<typeof createPilotStore>;
