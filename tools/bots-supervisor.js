#!/usr/bin/env node
"use strict";
const { join } = require("node:path");

// Runs the oracle, keeper and maker loops in one process tree so they cost one
// Render free web service's instance-hours instead of three.
const BOTS = [
  { name: "oracle", script: "ops-oracle.js", rpcEnv: "ORACLE_RPC_URL", keypairEnv: "ORACLE_AUTHORITY_KEYPAIR" },
  { name: "keeper", script: "ops-keeper.js", rpcEnv: "KEEPER_RPC_URL", keypairEnv: "KEEPER_KEYPAIR" },
  { name: "maker", script: "maker-worker-cli.js", rpcEnv: "MAKER_RPC_URL", keypairEnv: "MAKER_KEYPAIR" },
];

// Children never host HTTP (no PORT) and see only their own RPC URL and keypair;
// the maker refuses to start if another bot's keypair is set.
function childEnv(env, bot) {
  const out = { ...env, RPC_URL: env[bot.rpcEnv] || env.RPC_URL };
  delete out.PORT;
  for (const b of BOTS) {
    delete out[b.rpcEnv];
    if (b !== bot) delete out[b.keypairEnv];
  }
  return out;
}

const BASE_RESTART_MS = 5_000;
const MAX_RESTART_MS = 5 * 60_000;
// A bot that stayed up this long crashed for a new reason; restart it promptly.
const STABLE_MS = 5 * 60_000;

function startSupervisor({ env, spawn, schedule = setTimeout, cancel = clearTimeout, now = Date.now }) {
  const bots = {};
  const pending = new Set();
  let stopping = false;
  const run = (bot, failures) => {
    const startedAt = now();
    const child = spawn(process.execPath, [join(__dirname, bot.script), "--loop"], {
      env: childEnv(env, bot),
      stdio: "inherit",
    });
    const state = bots[bot.name];
    bots[bot.name] = { child, restarts: state ? state.restarts + 1 : 0, lastExit: state?.lastExit ?? null };
    bots[bot.name].exited = new Promise((resolve) =>
      child.on("exit", (code, signal) => {
        Object.assign(bots[bot.name], { child: null, lastExit: signal ?? `code ${code}` });
        resolve();
        if (stopping) return;
        const streak = now() - startedAt >= STABLE_MS ? 0 : failures;
        const timer = schedule(() => {
          pending.delete(timer);
          run(bot, streak + 1);
        }, Math.min(BASE_RESTART_MS * 2 ** streak, MAX_RESTART_MS));
        pending.add(timer);
      })
    );
  };
  for (const bot of BOTS) run(bot, 0);
  const status = () => {
    const out = {};
    for (const [name, b] of Object.entries(bots))
      out[name] = { running: b.child !== null, restarts: b.restarts, lastExit: b.lastExit };
    return { ok: !stopping && Object.values(out).every((b) => b.running), bots: out };
  };
  const stop = async (signal) => {
    stopping = true;
    for (const timer of pending) cancel(timer);
    for (const b of Object.values(bots)) b.child?.kill(signal);
    await Promise.all(Object.values(bots).map((b) => b.exited));
  };
  return { status, stop };
}

async function main() {
  const { spawn } = require("node:child_process");
  const http = require("node:http");
  const supervisor = startSupervisor({ env: process.env, spawn });
  const server = http.createServer((req, res) => {
    if (req.url !== "/healthz") {
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("Not Found");
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ service: "bots", ...supervisor.status() }));
  });
  server.listen(Number(process.env.PORT || 10000), "0.0.0.0");
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, async () => {
      await supervisor.stop(signal);
      server.close();
    });
}

module.exports = { startSupervisor };

if (require.main === module)
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
