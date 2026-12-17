"use strict";
/**
 * Measures what a bot process sends over the network, to find which loops use
 * up Render's outbound bandwidth allowance. Off unless TRAFFIC_METER_MS is set.
 *
 * On TLS sockets Node only exposes plaintext byte counts, so `bytesOut` leaves
 * out handshakes. Each new connection sends about 1.6 KB of handshake on
 * Node 22, so compare `connections` too.
 */

function createTrafficMeter() {
  const sockets = new Map(); // socket -> { host, reported }
  let hosts = {};
  let rpc = {};
  const host = (name) => (hosts[name] ??= { connections: 0, bytesOut: 0 });
  const collect = (socket) => {
    const entry = sockets.get(socket);
    const written = socket.bytesWritten;
    if (written === entry.reported) return;
    host(entry.host).bytesOut += written - entry.reported;
    entry.reported = written;
  };
  return {
    track(socket, name) {
      host(name).connections += 1;
      sockets.set(socket, { host: name, reported: 0 });
      socket.once("close", () => {
        collect(socket);
        sockets.delete(socket);
      });
    },
    /** Wraps web3.js's fetch; a batch body's bytes are split evenly across its calls. */
    rpcFetch(fetch) {
      return (url, init) => {
        const body = typeof init?.body === "string" ? init.body : "";
        let calls = [];
        try {
          const parsed = JSON.parse(body);
          calls = Array.isArray(parsed) ? parsed : [parsed];
        } catch {}
        for (const call of calls) {
          const entry = (rpc[call?.method ?? "unknown"] ??= { requests: 0, bodyBytes: 0 });
          entry.requests += 1;
          entry.bodyBytes += Buffer.byteLength(body) / calls.length;
        }
        return fetch(url, init);
      };
    },
    report() {
      for (const socket of sockets.keys()) collect(socket);
      const out = { hosts, rpc };
      hosts = {};
      rpc = {};
      return out;
    },
  };
}

/**
 * With TRAFFIC_METER_MS set, meters every outgoing socket in this process and
 * logs one JSON line per interval. Returns Connection options that also count
 * RPC calls per method; without the variable it returns {} and changes nothing.
 */
function installTrafficMeter(service, env = process.env, log = console.log) {
  const intervalMs = Number(env.TRAFFIC_METER_MS);
  if (!env.TRAFFIC_METER_MS) return {};
  if (!Number.isInteger(intervalMs) || intervalMs < 1000)
    throw Error("TRAFFIC_METER_MS must be an integer of at least 1000");
  const meter = createTrafficMeter();
  require("node:diagnostics_channel").subscribe("net.client.socket", ({ socket }) =>
    socket.once("connect", () =>
      meter.track(socket, socket.servername || socket._host || socket.remoteAddress || "unknown"),
    ),
  );
  setInterval(
    () => log(JSON.stringify({ service, status: "traffic", intervalMs, ...meter.report() })),
    intervalMs,
  ).unref();
  return { fetchMiddleware: (url, init, fetch) => meter.rpcFetch(fetch)(url, init) };
}

module.exports = { createTrafficMeter, installTrafficMeter };
