"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { createTrafficMeter } = require("./traffic-meter");

async function withServer(fn) {
  const server = net.createServer((socket) => socket.resume());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(server.address().port);
  } finally {
    server.close();
  }
}

const connect = (port) =>
  new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => resolve(socket));
  });
const write = (socket, bytes) =>
  new Promise((resolve) => socket.write(Buffer.alloc(bytes), resolve));
const close = (socket) =>
  new Promise((resolve) => socket.end(() => socket.once("close", resolve)));

test("reports connections and bytes sent per host since the last report", () =>
  withServer(async (port) => {
    const meter = createTrafficMeter();
    const longLived = await connect(port);
    meter.track(longLived, "rpc.example");
    await write(longLived, 300);
    const shortLived = await connect(port);
    meter.track(shortLived, "prices.example");
    await write(shortLived, 50);
    await close(shortLived);

    assert.deepEqual(meter.report().hosts, {
      "rpc.example": { connections: 1, bytesOut: 300 },
      "prices.example": { connections: 1, bytesOut: 50 },
    });

    await write(longLived, 120);
    assert.deepEqual(meter.report().hosts, {
      "rpc.example": { connections: 0, bytesOut: 120 },
    });
    await close(longLived);
    assert.deepEqual(meter.report().hosts, {});
  }));

test("counts JSON-RPC requests and body bytes per method and passes responses through", async () => {
  const meter = createTrafficMeter();
  const response = { ok: true };
  const seen = [];
  const fetch = meter.rpcFetch(async (url, init) => {
    seen.push([url, init]);
    return response;
  });
  const single = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [["a"]] });
  const batch = JSON.stringify([
    { jsonrpc: "2.0", id: 2, method: "getSignatureStatuses", params: [["s"]] },
    { jsonrpc: "2.0", id: 3, method: "getSignatureStatuses", params: [["t"]] },
  ]);

  assert.equal(await fetch("https://rpc.example", { method: "POST", body: single }), response);
  await fetch("https://rpc.example", { method: "POST", body: batch });
  await fetch("https://rpc.example", { method: "POST", body: single });

  assert.deepEqual(seen.map(([, init]) => init.body), [single, batch, single]);
  assert.deepEqual(meter.report().rpc, {
    getMultipleAccounts: { requests: 2, bodyBytes: 2 * Buffer.byteLength(single) },
    getSignatureStatuses: { requests: 2, bodyBytes: Buffer.byteLength(batch) },
  });
  assert.deepEqual(meter.report().rpc, {});
});
