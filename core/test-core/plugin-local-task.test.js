"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { RuntimeManager } = require("../lib/runtime-manager");
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function fixture() {
  const events = [], manager = new RuntimeManager({ models: { resolveAlias: () => ({ contextSize: 4096 }) }, onEvent: e => events.push(e) });
  let stopped = 0, loaded = 0;
  const engine = () => ({ endpoint: "http://fixture", contextSize: 4096, status: () => ({ running: true }), stop: async () => { stopped++; } });
  manager.runtime = engine(); manager.activeAlias = "chat"; manager.activeContextSize = manager.requestedContextSize = 4096;
  manager._load = async alias => { loaded++; manager.runtime = engine(); manager.activeAlias = alias; manager.activeContextSize = manager.requestedContextSize = 4096; return manager.runtime.endpoint; };
  return { manager, events, get stopped() { return stopped; }, get loaded() { return loaded; } };
}
test("plugin compute drains accepted network and local work before unloading, then resumes queued callers", async () => {
  const f = fixture(), network = await f.manager.acquireNetworkWork(), local = await f.manager.acquireFor("chat"), finish = deferred();
  let started = false;
  const work = f.manager.withLocalTask("Images", async () => { started = true; assert.equal(f.manager.runtime, null); await finish.promise; return "image"; });
  await tick(); assert.equal(f.manager.networkWorkPaused(), true); assert.equal(started, false); assert.equal(f.stopped, 0);
  network.release(); await tick(); assert.equal(started, false);
  local.release(); await tick(); assert.equal(started, true); assert.equal(f.stopped, 1);
  let admitted = false, loaded = false;
  const nextNetwork = f.manager.acquireNetworkWork().then(value => { admitted = true; return value; });
  const nextLocal = f.manager.acquireFor("chat").then(value => { loaded = true; return value; });
  await tick(); assert.equal(admitted, false); assert.equal(loaded, false); assert.deepEqual(f.manager.status().localTask, { name: "Images" });
  finish.resolve(); assert.equal(await work, "image");
  (await nextNetwork).release(); (await nextLocal).release();
  assert.equal(f.manager.networkWorkPaused(), false); assert.equal(f.manager.status().localTask, null);
});
test("explicit model preparation waits for a plugin engine and an errored task releases admission", async () => {
  const f = fixture(), finish = deferred();
  const work = f.manager.withLocalTask("Images", async () => { await finish.promise; throw Error("render failed"); });
  const failed = assert.rejects(work, /render failed/); await tick();
  const preparing = f.manager.ensure("other"); await tick(); assert.equal(f.loaded, 0);
  finish.resolve(); await failed; await preparing;
  assert.equal(f.loaded, 1); assert.equal(f.manager.activeAlias, "other"); assert.equal(f.manager.networkWorkPaused(), false);
});
test("cancelling a task waiting for accepted network work cannot unload or interrupt that work", async () => {
  const f = fixture(), network = await f.manager.acquireNetworkWork(), controller = new AbortController(); let dispatched = false;
  const work = f.manager.withLocalTask("Images", () => { dispatched = true; }, { signal: controller.signal });
  const failed = assert.rejects(work, { name: "AbortError" }); await tick(); controller.abort(); await failed;
  assert.equal(dispatched, false); assert.equal(f.stopped, 0); assert.equal(f.manager.networkWorkPaused(), false); network.release();
});
test("Core stop aborts plugin work but retains its compute slot until the child has exited", async () => {
  const f = fixture(), exiting = deferred(); let signal;
  const work = f.manager.withLocalTask("Images", async s => {
    signal = s; await new Promise(resolve => s.addEventListener("abort", resolve, { once: true })); await exiting.promise; s.throwIfAborted();
  });
  const failed = assert.rejects(work, { name: "AbortError" }); await tick();
  let stopped = false; const stopping = f.manager.stop().then(() => { stopped = true; }); await tick();
  assert.equal(signal.aborted, true); assert.equal(stopped, false); assert.equal(f.manager.networkWorkPaused(), true);
  exiting.resolve(); await failed; await stopping;
  assert.equal(stopped, true); assert.equal(f.manager.networkWorkPaused(), false); assert.equal(f.manager._localTasks.size, 0);
});
test("two plugin engines serialize and a cancelled queued plugin does not release the active engine", async () => {
  const f = fixture(), finish = deferred(), controller = new AbortController(); let second = false;
  const first = f.manager.withLocalTask("First", async () => finish.promise); await tick();
  const next = f.manager.withLocalTask("Second", async () => { second = true; }, { signal: controller.signal });
  const failed = assert.rejects(next, { name: "AbortError" }); await tick(); controller.abort(); await failed;
  assert.equal(second, false); assert.equal(f.manager.networkWorkPaused(), true); assert.equal(f.manager.status().localTask.name, "First");
  finish.resolve(); await first; assert.equal(f.manager.networkWorkPaused(), false);
});
