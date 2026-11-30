"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { Signer } = require("koilib");
const { Worker } = require("../lib/worker");
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };

function fixture(t) {
  const model = "small", hash = "a".repeat(64), events = [], reports = [], requests = [];
  let state = { activeAlias: model, loading: false, runtime: { running: false, kind: "llamacpp" } }, paused = false, loads = 0, releases = 0, admissions = 0;
  const runtime = { status: () => state, networkWorkPaused: () => paused,
    async acquireNetworkWork() { admissions++; return { release() { admissions--; } }; },
    async acquireFor(alias) { loads++; state = { activeAlias: alias, loading: false, runtime: { running: true, kind: "llamacpp" } }; return { release() { releases++; } }; } };
  const models = { catalog: { aliases: { [model]: { package: model, minRamGb: 1 } }, packages: { [model]: { sha256: hash } } },
    quarantineOf: () => false, packageStatus: () => ({ status: "ready" }) };
  const worker = new Worker({ schedulerUrl: "https://fixture.invalid", wallet: { address: Signer.fromSeed("earning-runtime-fixture").getAddress(), signHash: async () => "fixture" },
    runtime, models, modelPins: { [model]: hash }, fundedOnly: true, idlePollMs: 5000, onEvent: event => events.push(event) });
  worker.running = true; worker.token = "fixture"; worker._workAbort = new AbortController();
  worker._koinAvailable = true; worker._koinSession = "b".repeat(32); worker._koinSequence = 0;
  t.mock.method(global, "fetch", async (url, options) => {
    requests.push(String(url));
    if (String(url).endsWith("/koin/presence")) { reports.push(JSON.parse(options.body).report); return new Response("{}"); }
    throw Error("Unexpected fixture request");
  });
  t.after(() => worker.stop());
  return { worker, runtime, models, events, reports, requests, model,
    state: () => state, setState(value) { state = value; }, pause() { paused = true; },
    loads: () => loads, releases: () => releases, admissions: () => admissions };
}

test("healthy idle polls recover an exited model engine without restarting earning or registration", async t => {
  const f = fixture(t); let polls = 0;
  t.mock.method(global, "fetch", async (url, options) => {
    f.requests.push(String(url));
    if (String(url).endsWith("/koin/presence")) { f.reports.push(JSON.parse(options.body).report); return new Response("{}"); }
    assert.match(String(url), /\/worker\/next-job\?/);
    if (++polls === 2) f.worker.running = false;
    return new Response(null, { status: 204 });
  });
  await f.worker._koinPresence();
  await f.worker._run();
  assert.equal(polls, 2); assert.equal(f.loads(), 1); assert.equal(f.releases(), 1); assert.equal(f.admissions(), 0);
  assert.equal(f.reports[0].ready, false); assert.ok(f.reports.some(report => report.ready));
  assert.equal(f.worker.stats.lastError, null); assert.equal(f.worker.stats.runtimeRecoveries, 1);
  assert.equal(f.requests.some(url => url.includes("/worker/register")), false);
});

for (const condition of ["stopped", "backoff", "paused", "executing", "loading", "resident-local-model", "local-inference", "queued-local-inference"]) {
  test(`runtime recovery respects ${condition}`, async t => {
    const f = fixture(t);
    if (condition === "stopped") f.worker.running = false;
    if (condition === "backoff") f.worker._backoff = true;
    if (condition === "paused") f.pause();
    if (condition === "executing") f.worker._executing = true;
    if (condition === "loading") f.state().loading = true;
    if (condition === "resident-local-model") f.setState({ activeAlias: "private-local", runtime: { running: true } });
    if (condition === "local-inference") f.state().inference = { activeAlias: "private-local", queued: 0 };
    if (condition === "queued-local-inference") f.state().inference = { activeAlias: null, queued: 1 };
    await f.worker._recoverRuntime();
    assert.equal(f.loads(), 0); assert.equal(f.admissions(), 0); assert.equal(f.reports.length, 0);
  });
}

for (const condition of ["uninstalled", "pin-changed", "quarantined", "local-only", "private"]) {
  test(`runtime recovery never loads a model that became ${condition}`, async t => {
    const f = fixture(t);
    if (condition === "uninstalled") f.models.packageStatus = () => ({ status: "missing" });
    if (condition === "pin-changed") f.models.catalog.packages.small.sha256 = "c".repeat(64);
    if (condition === "quarantined") f.models.quarantineOf = () => true;
    if (condition === "local-only") f.models.catalog.aliases.small.localOnly = true;
    if (condition === "private") f.models.catalog.aliases.small.custom = true;
    await f.worker._recoverRuntime(); assert.equal(f.loads(), 0); assert.equal(f.reports.length, 0);
  });
}

test("Stop cancels recovery promptly and releases a late lease without reporting readiness", async t => {
  const f = fixture(t), started = deferred(), loading = deferred(); let signal, released = 0;
  f.runtime.acquireFor = async (_alias, options) => { signal = options.signal; started.resolve(); return loading.promise; };
  const recovering = f.worker._recoverRuntime(); await started.promise;
  await f.worker.stop(); await recovering;
  assert.equal(signal.aborted, true); assert.equal(f.admissions(), 0); assert.equal(f.reports.length, 0);
  loading.resolve({ release() { released++; } }); await tick();
  assert.equal(released, 1); assert.equal(f.worker.stats.runtimeRecoveries, undefined);
  assert.equal(f.events.some(event => event.type === "worker:runtime-recovered"), false);
});

test("entering backoff cancels an in-flight model recovery", async t => {
  const f = fixture(t), started = deferred(); let signal;
  f.runtime.acquireFor = async (_alias, options) => {
    signal = options.signal; started.resolve();
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const recovering = f.worker._recoverRuntime(); await started.promise;
  f.worker.setBackoff(true); await recovering;
  assert.equal(signal.aborted, true); assert.equal(f.admissions(), 0); assert.equal(f.reports.length, 0);
  assert.equal(f.worker.status().modelDiagnostics.length, 0);
});

test("failed recovery retains a bounded diagnostic and waits before retrying", async t => {
  const f = fixture(t), now = Date.now(), acquire = f.runtime.acquireFor; let time = now, attempts = 0;
  t.mock.method(Date, "now", () => time);
  f.runtime.acquireFor = async (...args) => { attempts++; if (attempts === 1) throw Error("Fixture engine exited"); return acquire(...args); };
  await f.worker._recoverRuntime(); await f.worker._recoverRuntime();
  assert.equal(attempts, 1); assert.equal(f.reports.length, 0); assert.equal(f.admissions(), 0);
  assert.deepEqual(f.worker.status().modelDiagnostics, [{ model: f.model, code: "model_load_failed", at: now }]);
  time += 60001; await f.worker._recoverRuntime();
  assert.equal(attempts, 2); assert.equal(f.loads(), 1); assert.equal(f.worker.stats.runtimeRecoveries, 1);
  assert.ok(f.reports.some(report => report.ready)); assert.equal(f.worker.status().modelDiagnostics.length, 0);
});

test("recovery heartbeat has one bounded request and is cancelled when recovery finishes", async t => {
  const f = fixture(t), started = deferred(), loading = deferred(); let beat, signal, heartbeats = 0;
  t.mock.method(global, "setInterval", callback => { beat = callback; return { unref() {} }; });
  t.mock.method(global, "clearInterval", () => {});
  t.mock.method(global, "fetch", async (url, options) => {
    if (String(url).includes("/worker/heartbeat")) {
      heartbeats++; signal = options.signal;
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    assert.match(String(url), /\/koin\/presence$/); return new Response("{}");
  });
  f.runtime.acquireFor = async () => { started.resolve(); return loading.promise; };
  const recovering = f.worker._recoverRuntime(); await started.promise;
  const first = beat(); await beat(); assert.equal(heartbeats, 1); assert.equal(signal.aborted, false);
  f.state().runtime.running = true; loading.resolve({ release() {} });
  await recovering; await first; assert.equal(signal.aborted, true);
});

test("a late unauthorized heartbeat cannot replace a newer token or restart a stopped worker", async t => {
  const f = fixture(t); let beat, response, registrations = 0;
  t.mock.method(global, "setInterval", callback => { beat = callback; return { unref() {} }; });
  t.mock.method(global, "clearInterval", () => {});
  t.mock.method(global, "fetch", async () => { response = deferred(); return response.promise; });
  f.worker._register = async () => { registrations++; };
  const stop = f.worker._startHeartbeat();
  let pending = beat(); f.worker.token = "newer-token";
  response.resolve(new Response(null, { status: 401 })); await pending; assert.equal(registrations, 0);
  pending = beat(); response.resolve(new Response(null, { status: 401 })); await pending; assert.equal(registrations, 1);
  pending = beat(); await f.worker.stop();
  response.resolve(new Response(null, { status: 401 })); await pending; assert.equal(registrations, 1);
  stop();
});

test("a local runtime started during admission is preserved without a recovery load", async t => {
  const f = fixture(t), admitted = deferred(), admission = deferred(); let released = 0;
  f.runtime.acquireNetworkWork = async () => { admitted.resolve(); return admission.promise; };
  const recovering = f.worker._recoverRuntime(); await admitted.promise;
  f.setState({ activeAlias: "private-local", runtime: { running: true } });
  admission.resolve({ release() { released++; } }); await recovering;
  assert.equal(f.loads(), 0); assert.equal(released, 1); assert.equal(f.reports.length, 0);
  assert.equal(f.state().activeAlias, "private-local");
});
