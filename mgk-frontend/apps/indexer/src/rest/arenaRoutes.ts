import type { FastifyInstance } from 'fastify';
import type { Store } from '../store.js';
import { arenaRoutes } from './arena.js';
import { arenaCoverageRoutes } from './arenaCoverage.js';
import { arenaPilotRoutes } from './arenaPilot.js';
import { arenaReceiptRoutes } from './arenaReceipts.js';

type Options = Parameters<typeof arenaRoutes>[1];

/** Every Arena HTTP route, registered together so main cannot omit one. */
export async function registerArenaRoutes(app: FastifyInstance, options: Options & { store: Store }) {
  await arenaCoverageRoutes(app, options.store, options.getRuntimeHealth);
  await arenaRoutes(app, options);
  await arenaPilotRoutes(app, options.store, options.season);
  await arenaReceiptRoutes(app, options.store);
}
