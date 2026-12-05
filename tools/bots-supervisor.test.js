"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { startSupervisor } = require("./bots-supervisor");

// Fake child processes and a manual clock: the supervisor's only boundaries.
function harness(env = {}) {
  const children = [];
  const timers = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    Object.assign(child, { cmd, args, env: opts.env, killed: null });
    child.kill = (signal) => {
      child.killed = signal;
      queueMicrotask(() => child.emit("exit", null, signal));
    };
    children.push(child);
    return child;
  };
  let clock = 0;
  const schedule = (fn, ms) => {
    const t = { fn, at: clock + ms };
    timers.push(t);
    return t;
  };
  const cancel = (t) => timers.includes(t) && timers.splice(timers.indexOf(t), 1);
  const advance = (ms) => {
    clock += ms;
    for (const t of timers.splice(0).sort((a, b) => a.at - b.at))
      t.at <= clock ? t.fn() : timers.push(t);
  };
  const supervisor = startSupervisor({
    env: { RPC_URL: "https://shared", PORT: "10000", ...env },
    spawn,
    schedule,
    cancel,
    now: () => clock,
  });
  const latest = (script) => children.filter((c) => c.args[0].endsWith(script)).at(-1);
  return { supervisor, children, advance, latest };
}

test("runs each bot in its own loop with its own RPC URL and no PORT", () => {
  const { children } = harness({ ORACLE_RPC_URL: "https://oracle", MAKER_RPC_URL: "https://maker" });
  const byScript = Object.fromEntries(children.map((c) => [c.args[0].split("/").at(-1), c]));
  assert.deepEqual(Object.keys(byScript).sort(), ["maker-worker-cli.js", "ops-keeper.js", "ops-oracle.js"]);
  for (const c of children) {
    assert.equal(c.args[1], "--loop");
    assert.equal(c.env.PORT, undefined);
    assert.equal(c.env.ORACLE_RPC_URL, undefined);
  }
  assert.equal(byScript["ops-oracle.js"].env.RPC_URL, "https://oracle");
  assert.equal(byScript["maker-worker-cli.js"].env.RPC_URL, "https://maker");
  assert.equal(byScript["ops-keeper.js"].env.RPC_URL, "https://shared");
});

test("gives each bot only its own keypair", () => {
  const { latest } = harness({
    ORACLE_AUTHORITY_KEYPAIR: "/s/oracle.json",
    KEEPER_KEYPAIR: "/s/keeper.json",
    MAKER_KEYPAIR: "/s/maker.json",
  });
  const keys = (script) =>
    ["ORACLE_AUTHORITY_KEYPAIR", "KEEPER_KEYPAIR", "MAKER_KEYPAIR"].filter((k) => latest(script).env[k]);
  assert.deepEqual(keys("ops-oracle.js"), ["ORACLE_AUTHORITY_KEYPAIR"]);
  assert.deepEqual(keys("ops-keeper.js"), ["KEEPER_KEYPAIR"]);
  assert.deepEqual(keys("maker-worker-cli.js"), ["MAKER_KEYPAIR"]);
});

test("restarts a bot that exits, backing off while it keeps crashing", () => {
  const { advance, latest } = harness();
  const first = latest("ops-oracle.js");
  first.emit("exit", 1, null);
  advance(4_999);
  assert.equal(latest("ops-oracle.js"), first);
  advance(1);
  const second = latest("ops-oracle.js");
  assert.notEqual(second, first);
  second.emit("exit", 1, null);
  advance(9_999);
  assert.equal(latest("ops-oracle.js"), second);
  advance(1);
  assert.notEqual(latest("ops-oracle.js"), second);
});

test("a bot that ran for a while restarts at the base delay again", () => {
  const { advance, latest } = harness();
  latest("ops-keeper.js").emit("exit", 1, null);
  advance(5_000);
  advance(10 * 60_000);
  const longLived = latest("ops-keeper.js");
  longLived.emit("exit", 1, null);
  advance(5_000);
  assert.notEqual(latest("ops-keeper.js"), longLived);
});

test("status reports a crashed bot as down until it restarts", () => {
  const { supervisor, advance, latest } = harness();
  assert.equal(supervisor.status().ok, true);
  latest("maker-worker-cli.js").emit("exit", 1, null);
  assert.deepEqual(supervisor.status().bots.maker, { running: false, restarts: 0, lastExit: "code 1" });
  assert.equal(supervisor.status().ok, false);
  advance(5_000);
  assert.deepEqual(supervisor.status().bots.maker, { running: true, restarts: 1, lastExit: "code 1" });
  assert.equal(supervisor.status().ok, true);
});

test("stop signals every bot, waits for them to exit, and restarts none", async () => {
  const { supervisor, children, advance } = harness();
  await supervisor.stop("SIGTERM");
  assert.deepEqual(children.map((c) => c.killed), ["SIGTERM", "SIGTERM", "SIGTERM"]);
  advance(60 * 60_000);
  assert.equal(children.length, 3);
  assert.equal(supervisor.status().ok, false);
});

test("stop cancels restarts that were already scheduled", async () => {
  const { supervisor, children, advance, latest } = harness();
  latest("ops-oracle.js").emit("exit", 1, null);
  await supervisor.stop("SIGTERM");
  advance(60 * 60_000);
  assert.equal(children.length, 3);
});
