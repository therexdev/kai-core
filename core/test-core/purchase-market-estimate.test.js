"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { PurchaseMarketEstimate, RPCS, VIEW, MANAGER, FEED } = require("../lib/koin-network/purchase-market-estimate");
const { MARKET } = require("../lib/koin-network/purchase-market");
const START = 1800000000000, HASH = "0x" + "a".repeat(64), PARENT = "0x" + "b".repeat(64);
const words = (...values) => "0x" + values.map(value => BigInt(value).toString(16).padStart(64, "0")).join("");
function fixture({ response, wait } = {}) {
  let now = START; const requests = [], waits = [];
  const anchor = { number: "0x100", timestamp: "0x" + (START / 1000 - 600).toString(16), hash: HASH, parentHash: PARENT };
  const result = request => {
    if (request.method === "eth_chainId") return "0x1";
    if (request.method === "eth_getBlockByNumber") return anchor;
    const [{ to, data }, block] = request.params;
    assert.deepEqual(block, { blockHash: HASH, requireCanonical: true });
    if (to === VIEW && data === "0xdc4c90d3") return words(MANAGER);
    if (to === VIEW && data.startsWith("0xc815641c")) return words((1n << 96n) / 8n, 0, 0, MARKET.fee);
    if (to === VIEW && data.startsWith("0xfa6793d5")) return words(1000000000000n);
    if (data === "0x313ce567") return words(to === MARKET.quoteToken ? 6 : 8);
    if (to === FEED && data === "0xfeaf968c") return words(1, 100000000, START / 1000 - 700, START / 1000 - 650, 1);
    throw Error("Unexpected market request");
  };
  const reader = new PurchaseMarketEstimate({ clock: () => now, wait: async (ms, signal) => {
    waits.push(ms); signal.throwIfAborted(); if (wait) await wait(ms, signal); now += ms; signal.throwIfAborted();
  }, fetchImpl: async (url, options) => {
    options.signal.throwIfAborted(); const batch = JSON.parse(options.body);
    assert.ok(RPCS.includes(url)); assert.equal(options.redirect, "error"); assert.ok(Array.isArray(batch) && batch.length <= 3);
    requests.push({ url, at: now, batch });
    const results = batch.map(request => ({ jsonrpc: "2.0", id: request.id, result: result(request) })).reverse();
    return response?.({ url, batch, results, count: requests.length }) || Response.json(results);
  } });
  return { reader, requests, waits, now: () => now };
}

test("market estimates use paced batches of at most three and compare both independent RPCs", async () => {
  const f = fixture(), price = await f.reader.read(new AbortController().signal);
  assert.equal(price.usdPerKoinAtoms, "156250000"); assert.equal(price.anchorHash, HASH);
  assert.equal(price.referenceKind, "market-estimate"); assert.ok(price.expiresAt > f.now());
  for (const url of RPCS) {
    const requests = f.requests.filter(request => request.url === url);
    assert.deepEqual(requests.map(request => request.batch.length), [2, 3, 3, 1, 1]);
    for (let i = 1; i < requests.length; i++) assert.ok(requests[i].at - requests[i - 1].at >= 1200);
  }
  assert.equal(f.requests.length, 10, "twenty individual RPC calls fit in ten bounded HTTP requests");
  assert.deepEqual(await f.reader.read(new AbortController().signal), price); assert.equal(f.requests.length, 10);
});

test("concurrent displays share one observation and closing one does not cancel the other", async () => {
  const f = fixture(), closing = new AbortController();
  const first = f.reader.read(closing.signal), second = f.reader.read(new AbortController().signal);
  closing.abort(); await assert.rejects(first, { name: "AbortError" });
  assert.equal((await second).usdPerKoinAtoms, "156250000"); assert.equal(f.requests.length, 10);
});

test("one rate limit retries the same read batch after its bounded Retry-After", async () => {
  const f = fixture({ response: ({ count }) => count === 1 ? new Response(null, { status: 429, headers: { "retry-after": "2" } }) : null });
  assert.equal(await f.reader.rpc(RPCS[0], "eth_chainId", [], new AbortController().signal), "0x1");
  assert.equal(f.requests.length, 2); assert.deepEqual(f.requests[0].batch, f.requests[1].batch); assert.deepEqual(f.waits, [2000]);
});

for (const status of [502, 503, 504]) {
  test(`an HTTP ${status} gets one paced read-only retry`, async () => {
    const f = fixture({ response: ({ count }) => count === 1 ? new Response(null, { status }) : null });
    assert.equal(await f.reader.rpc(RPCS[0], "eth_chainId", [], new AbortController().signal), "0x1");
    assert.equal(f.requests.length, 2); assert.deepEqual(f.requests[0].batch, f.requests[1].batch); assert.deepEqual(f.waits, [1200]);
  });
}

for (const error of [new DOMException("RPC timed out", "TimeoutError"), new TypeError("fetch failed")]) {
  test(`a transport ${error.name} gets one paced read-only retry`, async () => {
    const f = fixture({ response: ({ count }) => { if (count === 1) throw error; } });
    assert.equal(await f.reader.rpc(RPCS[0], "eth_chainId", [], new AbortController().signal), "0x1");
    assert.equal(f.requests.length, 2); assert.deepEqual(f.requests[0].batch, f.requests[1].batch);
  });
}

test("persistent rate limits and long retry windows fail without an unbounded loop", async () => {
  for (const seconds of ["0", "30"]) {
    const f = fixture({ response: () => new Response(null, { status: 429, headers: { "retry-after": seconds } }) });
    await assert.rejects(f.reader.rpc(RPCS[0], "eth_chainId", [], new AbortController().signal), /connection unavailable/);
    assert.equal(f.requests.length, seconds === "0" ? 2 : 1);
  }
});

test("closing during rate-limit backoff cancels before another request", async () => {
  const controller = new AbortController();
  const f = fixture({ response: () => new Response(null, { status: 429 }), wait: () => controller.abort() });
  await assert.rejects(f.reader.rpc(RPCS[0], "eth_chainId", [], controller.signal), { name: "AbortError" });
  assert.equal(f.requests.length, 1);
});

for (const [reason, corrupt] of [["duplicate IDs", results => [results[0], results[0]]], ["missing replies", results => results.slice(0, 1)],
  ["extra replies", results => [...results, { ...results[0], id: 9999 }]], ["unknown IDs", results => results.map(r => ({ ...r, id: 9999 }))],
  ["RPC errors", results => results.map(r => ({ ...r, error: { code: -32000, message: "Unavailable" } }))],
  ["missing results", results => results.map(({ result, ...rest }) => rest)]]) {
  test(`batch responses with ${reason} cannot provide a price`, async () => {
    const f = fixture({ response: ({ results }) => Response.json(corrupt(results)) });
    await assert.rejects(f.reader.rpcBatch(RPCS[0], [["eth_chainId", []], ["eth_getBlockByNumber", ["finalized", false]]], new AbortController().signal), /could not be verified/);
  });
}

test("a disagreeing second RPC never becomes a single-source estimate", async () => {
  const f = fixture({ response: ({ url, batch, results }) => {
    if (url !== RPCS[1]) return;
    for (const request of batch) if (request.method === "eth_call" && request.params[0].data.startsWith("0xfa6793d5"))
      results.find(r => r.id === request.id).result = words(1000000000001n);
    return Response.json(results);
  } });
  await assert.rejects(f.reader.read(new AbortController().signal), /observations disagree/);
  assert.equal(f.reader.cache, null);
});

test("a fresh finalized block must still be canonical after both price reads", async () => {
  const f = fixture({ response: ({ batch, results }) => {
    if (batch.some(request => request.method === "eth_getBlockByNumber" && request.params[0] === "0x100")) {
      results[0].result = { ...results[0].result, hash: "0x" + "c".repeat(64) }; return Response.json(results);
    }
  } });
  await assert.rejects(f.reader.read(new AbortController().signal), /changed during the check/);
  assert.equal(f.reader.cache, null);
});
