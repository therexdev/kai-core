"use strict";

const crypto = require("crypto");
const { presenceHash } = require("./koin-network/presence");
const ProviderDiagnostics = require("./koin-network/provider-diagnostics");

/*
 * Earn worker (M2 step 3, §5.7): started by the Earn toggle. Connects
 * OUTBOUND to the project scheduler (§13 — no inbound ports), long-polls for
 * approved jobs (§31), runs them through the local runtime ladder, and
 * submits receipts signed with the wallet key (§17). Stop is immediate (§10):
 * the loop checks a flag between polls and in-flight work finishes cleanly.
 */
// How often the block-producer snapshot is refreshed to the scheduler. Long
// enough to be invisible (it is one small POST), short enough that a dashboard
// is never showing numbers from a different hour.
const PRODUCER_REPORT_MS = 5 * 60 * 1000;

class Worker {
  /**
   * §7.4 anti-Sybil signal #3 — a deterministic DEVICE fingerprint: the hash
   * of hardware facts that don't change between runs (chip, cores, memory,
   * GPUs, platform). Two wallets on one machine hash the same; a fleet of
   * clones on identical VMs also hashes the same — which is exactly the
   * point: fingerprint collisions are a SIGNAL for the reputation shadow,
   * never an automatic verdict. Self-reported and spoofable by a modified
   * client, like every other single signal — the gate design stacks them.
   * Coarse by construction: nothing here identifies a person or a serial
   * number, and it never leaves the machine except toward the scheduler
   * the user opted into earning with.
   */
  static fingerprint(hw) {
    const crypto = require("crypto");
    const parts = [
      hw?.platform ?? "",
      hw?.arch ?? "",
      hw?.cpu?.model ?? "",
      String(hw?.cpu?.cores ?? ""),
      // Rounded GB, not bytes: byte counts wobble with firmware/OS carve-outs.
      String(hw?.ramBytes ? Math.round(hw.ramBytes / 1e9) : ""),
      ...(Array.isArray(hw?.gpus) ? hw.gpus.map((g) => g?.name ?? g?.model ?? "").sort() : []),
    ];
    return crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
  }

  constructor({ schedulerUrl, wallet, providerSigner = null, runtime, hardware, models, modelPins = null, idlePollMs = 45000, producer, onEvent, fundedOnly = false, qualificationTarget = null, catalogExtension = null, koinMainnetPilotJobs = false, koinMainnetTarget = null, koinShadowJobs = process.env.KAI_KOIN_SHADOW_JOBS === "1", koinFundedRehearsalJobs = process.env.KAI_KOIN_FUNDED_REHEARSAL_JOBS === "1" }) {
    this.schedulerUrl = String(schedulerUrl || "").replace(/\/$/, "");
    if (providerSigner && (wallet || !fundedOnly || !qualificationTarget || ["register", "presence", "assign", "qualification", "chunk", "result", "release"].some(k => typeof providerSigner[k] !== "function"))) throw Error("A scoped provider signer and pinned funded deployment are required");
    this.providerSigner = providerSigner;
    this.wallet = providerSigner ? null : wallet; // Legacy wallet signing remains isolated from delegated earning.
    this.runtime = runtime; // RuntimeManager
    this.hardware = hardware;
    this.models = models || null; // ModelManager — advertises what this machine can serve
    if (modelPins !== null && (typeof modelPins !== "object" || Array.isArray(modelPins) || !Object.keys(modelPins).length || Object.keys(modelPins).length > 64 ||
        Object.entries(modelPins).some(([id, hash]) => !/^[a-zA-Z0-9._-]{1,100}$/.test(id) || !/^[a-f0-9]{64}$/.test(hash)))) throw Error("Approved provider model pins required");
    this.modelPins = modelPins === null ? null : Object.freeze({ ...modelPins });
    this.fundedOnly = fundedOnly === true;
    if (!Number.isInteger(idlePollMs) || idlePollMs < 5000 || idlePollMs > 45000 || (idlePollMs !== 45000 && !this.fundedOnly)) throw Error("Bounded funded provider poll interval required");
    this.idlePollMs = idlePollMs;
    this.catalogExtension = require("./koin-network/catalog-extension").validate(catalogExtension,qualificationTarget?.policyHash);
    this.qualificationTarget = qualificationTarget ? require("./koin-network/session-delegation").target(qualificationTarget) : null;
    if (this.qualificationTarget && !this.fundedOnly) throw Error("Qualification requires the explicitly configured provider");
    this.koinMainnetPilotJobs = koinMainnetPilotJobs === true;
    this.koinMainnetTarget = this.koinMainnetPilotJobs ? require("./koin-network/session-delegation").target(koinMainnetTarget) : null;
    if (this.koinMainnetPilotJobs && !require("./koin-network/payment-network").protocol(this.koinMainnetTarget).paymentsEnabled) throw Error("Pinned mainnet worker target required");
    this.koinFundedRehearsalJobs = koinFundedRehearsalJobs === true;
    this.koinShadowJobs = koinShadowJobs === true; // explicit experiment opt-in
    /*
     * Optional: an async () => producer snapshot, so the account page can show
     * the Koinos block producer next to the AI worker. Injected rather than
     * reached for, because the two are independent — plenty of machines earn
     * with models and produce no blocks, and the reverse — and the worker must
     * not grow a hard dependency on the node service to register.
     */
    this.producer = typeof producer === "function" ? producer : null;
    this.onEvent = onEvent || (() => {});
    this.running = false;
    this._startGeneration = 0;
    this.token = null;
    // Health fields exist so "Earning" in the UI can never silently mean
    // "talking to nobody": the Earn tab renders last contact and last error.
    this.stats = { jobsDone: 0, receiptsAccepted: 0, since: null, lastPollOkAt: null, lastJobAt: null, lastError: null };
    this._modelDiagnostics = new Map();
    this._diagnosticAddress = this.address;
    this._loop = null;
    this._pollAbort = null; // aborts the idle long-poll so stop is immediate (§10)
    /*
     * Courtesy backoff (load guard): while true, the loop does not poll for
     * jobs at all, so this machine simply leaves the roster — the same thing
     * that happens when a laptop lid closes, and the scheduler already
     * treats it as ordinary churn. NOT the same as stop(): the worker stays
     * "running" (the user's Earn switch is still on), the watchdog stays
     * alive, and clearing the flag re-registers immediately.
     */
    this._backoff = false;
    this.backoffReason = null;
  }

  /**
   * Enter or leave courtesy backoff. Idempotent. On entry the in-flight
   * idle poll is recalled so no job can be assigned to a machine whose
   * owner needs it; on exit registration is immediate so the roster shows
   * the machine again in seconds rather than at the watchdog's leisure.
   */
  setBackoff(on, reason) {
    on = !!on;
    if (on === this._backoff) return;
    this._backoff = on;
    this.backoffReason = on ? String(reason || "machine busy") : null;
    if (on) {
      this.stats.backoffs = (this.stats.backoffs || 0) + 1;
      this.stats.backoffSince = new Date().toISOString();
      this._runtimeRecoveryAbort?.abort();
      this._pollAbort?.abort();
      this.onEvent({ type: "worker:backoff", reason: this.backoffReason });
    } else {
      this.stats.backoffSince = null;
      this.onEvent({ type: "worker:backoff-cleared" });
      if (this.running && !this.runtime.networkWorkPaused?.()) this._register().catch(() => {}); // watchdog retries on failure
    }
  }

  /** Producer stats for registration, or null. Swallows everything: a node
   *  that is stopped, unreadable or absent must not stop this machine
   *  earning, which is the thing the user actually switched on. */
  async _producerSnapshot() {
    if (!this.producer) {
      this.producerNote = "This build does not report a block producer.";
      this.producerLast = null;
      return null;
    }
    try {
      const p = await this.producer();
      if (!p || (p.producingVhp == null && p.networkVhp == null)) {
        // A missing estimate is not itself a stopped producer. Docker log
        // tails can rotate past the once-a-minute VHP pair or briefly answer
        // empty under host pressure. The snapshot probes the actual service
        // state so the UI can distinguish that harmless gap from a stopped
        // service instead of turning one parser miss into a red alarm.
        if (p?.nodeState === "running") {
          this.producerNote = "The block producer is running, but its latest VHP estimate was not present in the recent log. This does not mean block production stopped; KAI will check again automatically.";
        } else if (p?.nodeState === "syncing") {
          this.producerNote = "The Koinos node is running and still syncing. Block production will be checked again after it catches up.";
        } else if (p?.nodeState === "producer-stopped") {
          this.producerNote = "The Koinos node is running, but its block-producer service is not running. KAI's node recovery will retry it automatically.";
        } else if (p?.nodeState === "stopped") {
          this.producerNote = "The Koinos node is stopped. Start it to resume block production.";
        } else {
          this.producerNote = "No recent block-producer estimate is available yet. KAI will check the node again automatically.";
        }
        this.producerLast = null;
        return null;
      }
      this.producerNote = null;
      this.producerLast = p;
      return p;
    } catch (e) {
      // A node whose log cannot be read at all: docker down, a container
      // named differently, permissions. Naming it beats a blank card.
      this.producerNote = `Could not read the node's log: ${String(e?.message || e).slice(0, 160)}`;
      this.producerLast = null;
      return null;
    }
  }

  status() {
    if (this._diagnosticAddress !== this.address) { this._modelDiagnostics.clear(); this._diagnosticAddress = this.address; }
    return {
      running: this.running,
      scheduler: this.schedulerUrl || null,
      // Per-model advertise verdicts from the last registration (null before
      // one happens) — the UI's answer to "why isn't my model serving?".
      modelGate: this.modelGate ?? null,
      ramGb: this.ramGb ?? null,
      /*
       * What this machine last told the network about its Koinos block
       * producer, and — when it told it nothing — why.
       *
       * The card on the account page is drawn from this, so an absent card has
       * exactly one cause and the user should not have to guess which. The
       * reason is kept next to the value for the same reason modelGate is:
       * "why is my thing not showing up?" deserves the rule that actually
       * fired, not silence.
       */
      producer: this.producerLast ?? null,
      producerNote: this.producerNote ?? null,
      // Courtesy backoff: "paused, on purpose, because the owner is using
      // the machine" — the Earn pane renders this instead of a dead-looking
      // worker, which would be the next bug report.
      backoff: this._backoff,
      backoffReason: this.backoffReason,
      ...this.stats,
      modelDiagnostics: ProviderDiagnostics.sanitize([...this._modelDiagnostics.values()], Object.keys(this.modelPins || {})),
    };
  }

  get address() { return this.providerSigner?.address || this.wallet?.address; }

  async _register(signal) {
    // Single-flight, and the poll in the air is aborted afterward. The
    // scheduler keeps ONE token per address, so a register invalidates
    // whatever token the in-flight long-poll is carrying — without this,
    // the watchdog and the poll loop invalidate each other's tokens in a
    // perpetual 401 storm: ~90s on the roster after each register, then
    // aged off until the next one, in a 2–4 minute oscillation (field
    // finding — the night's actual final boss, timestamped by monitors).
    if (this._registerGate) return this._registerGate;
    const controller = this._registerAbort = new AbortController();
    const requestSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000), ...(signal ? [signal] : [])]);
    this._registerGate = (async () => {
      requestSignal.throwIfAborted();
      const address = this.address;
      // Advertise the models actually on disk so the scheduler only hands
      // this machine jobs it can serve — a job for a missing model would
      // trigger a mid-lease gigabyte download and time out. Private models
      // stay private: custom imports and dev builds never ride the network
      // (unpriced, unvetted weights) — the scheduler enforces this too.
      // And only models this machine can serve COMFORTABLY: downloading a
      // model bigger than your RAM must not make you eligible for its jobs
      // (field feedback — it would reward hoarding over capability). The
      // same minRamGb line the catalog shows buyers gates what we offer.
      const ramGb = this.hardware?.ramBytes ? this.hardware.ramBytes / 1e9 : null;
      /*
       * VRAM counts, and until now it did not.
       *
       * `minRamGb` was compared against os.totalmem() alone, which treats
       * system RAM as a proxy for capability. On a desktop that is roughly
       * true. On anything with a real GPU the two are decoupled, and the
       * proxy fails in the direction that matters: a 48 GB card in a box with
       * modest system RAM was refused the very classes it serves FASTEST,
       * while a RAM-rich CPU-only machine was waved into classes it serves at
       * a crawl. Found while exploring cloud GPU hosting, but it is a
       * consumer-hardware bug too — a 24 GB 4090 next to 16 GB of DDR4 is an
       * ordinary gaming PC.
       *
       * MAX, not sum: the question is whether EITHER memory pool can hold the
       * model. Summing would claim a partial-offload split that only works
       * when the overflow half still fits in RAM — exactly the case that
       * swaps. Comparing the same minRamGb threshold against VRAM is
       * conservative (weights are far smaller than the CPU-inference headroom
       * the number was calibrated for), which is the right way to be wrong.
       */
      const vramGb = Math.max(
        0,
        ...(Array.isArray(this.hardware?.gpus) ? this.hardware.gpus.map((g) => (Number(g?.vramMb) || 0) / 1024) : [0])
      );
      const capacityGb = ramGb == null ? (vramGb || null) : Math.max(ramGb, vramGb);
      // Round like the capabilities report below does (field finding: a
      // "4 GB" Raspberry Pi sees ~3.9 GB after the GPU carve-out, so a
      // strict minRamGb<=ramGb refused Koinos Fast on the exact machine it
      // was named for — while the scheduler, receiving the ROUNDED ramGb,
      // would have accepted it. One fit rule, both sides).
      const fits = (a) => capacityGb == null || !a.minRamGb || a.minRamGb <= Math.round(capacityGb);
      const approved = (a) => {
        if (a.localOnly || this.models.catalog?.aliases?.[a.alias]?.localOnly) return false;
        if (!this.modelPins) return true;
        const alias = this.models.catalog?.aliases?.[a.alias], pack = this.models.catalog?.packages?.[alias?.package];
        return !!alias && !this.models.quarantineOf?.(alias.package) && this.modelPins[a.alias] === pack?.sha256 && !!this.modelPins[a.alias];
      };
      // Per-model verdicts, kept on the worker so the UI can always answer
      // "why is my model not on the network?" with the actual rule that
      // fired (Pi field finding 2026-08-19: the machine sat online with an
      // empty advertisement and nothing anywhere said why).
      this.modelGate = this.models
        ? this.models.aliases().filter((a) => a.status === "ready").map((a) => ({
            alias: a.alias,
            advertised: !a.custom && !a.dev && fits(a) && approved(a),
            // A CODE, not a substring of the prose. The "nothing fits" notice
            // below used to test reason.includes("GB RAM") — which is a rule
            // that silently stops firing the day someone rewords the message,
            // and rewording it is exactly what adding VRAM required.
            reasonCode: a.custom ? "private" : a.dev ? "dev" : !approved(a) ? "unapproved" : fits(a) ? null : "too-big",
            reason: a.custom
              ? "private import — never advertised"
              : a.dev
                ? "dev build — never advertised"
                : !approved(a)
                  ? "model is not approved for this network"
                : fits(a)
                  ? null
                  : `needs ${a.minRamGb} GB — this machine reports ${Math.round(ramGb ?? 0)} GB RAM${vramGb ? ` and ${Math.round(vramGb)} GB VRAM` : ""}`,
          }))
        : [];
      this.ramGb = ramGb == null ? null : Math.round(ramGb);
      const ready = this.modelGate.filter((g) => g.advertised).map((g) => g.alias);
      /*
       * One runtime slot can truthfully HOLD only one model at a time. Keep
       * advertising every downloaded class (paid requests may ask for any of
       * them), but tell the scheduler which one its automatic probes should
       * prefer. Without this hint the fair seed rotation deliberately picks a
       * different class every time: on a GPU desktop that means unloading and
       * reloading several GB of weights every few minutes, which field logs
       * showed as repeated model-warming/runtime:switching and brief UI stalls.
       *
       * Stable for this Worker session. Prefer a model already resident when
       * Earn starts; otherwise use the first servable catalog entry. A real
       * consumer request may still switch models, but background health probes
       * no longer manufacture switches of their own.
       */
      if (!ready.includes(this.preferredModel)) {
        const resident = this.runtime?.activeAlias;
        this.preferredModel = ready.includes(resident) ? resident : (ready[0] || null);
      }
      // Every downloaded model is too big for this machine: say so instead
      // of silently earning nothing (the empty advertisement is correct —
      // this machine has nothing it can serve the network comfortably).
      if (this.models && ready.length === 0 && this.modelGate.some((g) => g.reasonCode === "too-big")) {
        const short = this.modelGate.filter((g) => g.reasonCode === "too-big").map((g) => `${g.alias} (${g.reason})`).join("; ");
        this.onEvent({
          type: "worker:no-servable-models",
          message: `No model on this machine fits its memory, so nothing is offered to the network: ${short}. Download a smaller model (like Qwen 2.5 1.5B) to serve and earn.`,
        });
      }
      /*
       * Prove the address belongs to this wallet (FIND-NET-001).
       *
       * The address IS the payee, and until now the scheduler took it on
       * trust: anyone who could reach it could register under someone else's
       * wallet and collect their jobs and their place on the payout roster.
       * A signature over sha256("register|<address>|<ts>") settles it with
       * the same key that already signs every receipt.
       *
       * The "register|" prefix is not decoration. A network chat request
       * signs "consume|<address>|<ts>|<messages>" with this same key and
       * sends it to this same server, so without separate domains this app
       * would be handing out a reusable registration proof for its own
       * wallet on every paid request.
       *
       * Never fatal. A machine that cannot sign right now should still be
       * able to earn while the scheduler is in shadow mode; the event says
       * what happened, and the scheduler's own refusal is what will say so
       * unmissably once proofs are required.
       */
      let proof = this.providerSigner ? { ts: Date.now() } : null;
      if (!this.providerSigner) try {
        const ts = Date.now();
        const hash = crypto.createHash("sha256").update(`register|${address}|${ts}`).digest();
        proof = { ts, signature: await this.wallet.signHash(hash) };
      } catch (e) {
        this.onEvent({
          type: "worker:proof-failed",
          message: `Could not sign the registration proof for ${address}: ${e?.message || e}. Earning still works for now, but a future scheduler will require it.`,
        });
      }
      requestSignal.throwIfAborted();
      const registration = {
          address,
          ...(proof || {}),
          // RAM rides along so the scheduler can apply the same fit rule
          // server-side — the honest-client filter alone can't bind stale
          // or modified clients.
          capabilities: {
            ...(this.hardware?.capabilities ?? {}),
            koinShadowJobs: this.koinShadowJobs ? 1 : 0,
            koinFundedRehearsalJobs: this.koinFundedRehearsalJobs ? 1 : 0,
            koinMainnetPilotJobs: this.koinMainnetPilotJobs ? 1 : 0,
            koinMeteredStreaming: this.koinMainnetPilotJobs || this.koinFundedRehearsalJobs ? 1 : 0,
            koinQualification: this.qualificationTarget ? 1 : 0,
            koinRuntimeReadiness: this.qualificationTarget && this.providerSigner && this.modelPins ? 1 : 0,
            // This claim is covered by the scoped device registration proof.
            // Availability still requires fresh qualification for every model.
            koinModelOnDemand: this.providerSigner && this.modelPins ? 1 : 0,
            ...(ramGb ? { ramGb: Math.round(ramGb) } : {}),
            ...(this.preferredModel ? { preferredModel: this.preferredModel } : {}),
          },
          models: ready,
          // §7.4 anti-Sybil signal #3 (SHADOW): many wallets on one device —
          // or one device image cloned across a fleet — collide here.
          fingerprint: Worker.fingerprint(this.hardware),
          // Block-producer snapshot, when this machine also runs a Koinos node.
          // Never blocks or fails registration: earning must not depend on it.
          producer: await this._producerSnapshot(),
      };
      if (this.providerSigner) registration.signature = await this.providerSigner.register(registration);
      requestSignal.throwIfAborted();
      const r = await fetch(`${this.schedulerUrl}/worker/register`, {
        method: "POST", signal: requestSignal,
        headers: { "content-type": "application/json", connection: "close" }, body: JSON.stringify(registration),
      });
      const j = await r.json();
      requestSignal.throwIfAborted();
      if (!j.ok) throw new Error(`Scheduler refused registration: ${j.error}`);
      this.token = j.token;
      this._koinAvailable = j.koinShadow === true;
      // The old token just died server-side: recall the in-flight poll so
      // the loop re-polls with the fresh token immediately instead of
      // waiting out a hold to receive a 401.
      this._pollAbort?.abort();
    })().finally(() => {
      this._registerGate = null;
      if (this._registerAbort === controller) this._registerAbort = null;
    });
    return this._registerGate;
  }

  async start(signal) {
    if (this.running) return this.status();
    if (!this.schedulerUrl) throw new Error("No scheduler URL configured (KAI_SCHEDULER_URL)");
    if (!this.address) throw new Error("Earning needs a wallet — create one first");

    const generation = ++this._startGeneration;
    await this._register(signal);
    signal?.throwIfAborted();
    if (generation !== this._startGeneration) throw Error("Provider startup cancelled");
    this.running = true;
    this._workAbort = new AbortController();
    this._koinSession = crypto.randomBytes(16).toString("hex");
    this._koinSequence = 0;
    this._networkPauseRelease = this.runtime.onNetworkWorkPause?.(() => {
      if (this.runtime.networkWorkPaused?.()) this._runtimeRecoveryAbort?.abort();
      this._koinPresence().catch(() => {});
    });
    this._koinPresence().catch(() => {});
    this._koinTimer = setInterval(() => this._koinPresence().catch(() => {}), 25000);
    this._koinTimer.unref?.();
    this.stats.since = new Date().toISOString();
    this.onEvent({ type: "worker:started", scheduler: this.schedulerUrl });
    this._startLoop();
    // Watchdog: "the pane says Online but the network disagrees" must be
    // impossible. If polls have been silent too long, re-register; if the
    // loop itself died, restart it. Runs while earning is on.
    this._lastTickAt = Date.now();
    this._watchdog = setInterval(async () => {
      if (!this.running) return;
      // Frozen-clock detection: if this 60s timer fired FAR later than
      // scheduled, the whole process was suspended (OS standby) — timers
      // don't drift minutes on a running machine. Re-register immediately
      // and count it, so the pane can tell the user their power settings
      // are pausing earning (field finding: an idle Windows laptop
      // suspended the app and the node silently fell off the roster).
      const gap = Date.now() - this._lastTickAt;
      this._lastTickAt = Date.now();
      if (gap > 180000) {
        this.stats.standbyResumes = (this.stats.standbyResumes || 0) + 1;
        this.stats.lastStandbyAt = new Date().toISOString();
        this.onEvent({ type: "worker:resumed-from-standby", suspendedSecs: Math.round(gap / 1000) });
        try {
          if (!this._backoff && !this.runtime.networkWorkPaused?.()) await this._register();
        } catch { /* next tick retries */ }
        return;
      }
      if (this._loopDone) {
        this.onEvent({ type: "worker:watchdog-restarted-loop" });
        this._startLoop();
        return;
      }
      /*
       * Refresh the block-producer snapshot on its own cadence.
       *
       * It used to ride ONLY on registration, and in steady state a healthy
       * long-poll means this worker may not re-register for hours — so the
       * website showed VHP and a block rate from whenever the app last
       * started. Reported as "the account page isn't updating", and it wasn't.
       *
       * This is a small POST rather than a re-registration on purpose:
       * registering mints a new token and kills the in-flight long poll, which
       * is far too disruptive to do every few minutes just to freshen a number.
       */
      if (this.token && Date.now() - (this._producerSentAt || 0) > PRODUCER_REPORT_MS) {
        this._producerSentAt = Date.now();
        try {
          const p = await this._producerSnapshot();
          if (p) {
            await fetch(`${this.schedulerUrl}/worker/producer?token=${encodeURIComponent(this.token)}`, {
              method: "POST",
              headers: { "content-type": "application/json", connection: "close" },
              body: JSON.stringify({ producer: p }),
            });
          }
        } catch { /* never let a cosmetic report disturb earning */ }
      }

      const last = this.stats.lastPollOkAt ? new Date(this.stats.lastPollOkAt).getTime() : 0;
      // Backoff makes polls silent ON PURPOSE — the watchdog re-registering
      // through it would put the machine straight back on the roster the
      // guard just took it off.
      if (this.running && !this._executing && !this._backoff && !this.runtime.networkWorkPaused?.() && Date.now() - last > 150000) {
        try {
          await this._register();
          this.onEvent({ type: "worker:watchdog-reregistered" });
        } catch {
          /* scheduler unreachable — pane shows the retry state */
        }
      }
    }, 60000);
    this._watchdog.unref?.();
    return this.status();
  }

  _startLoop() {
    this._loopDone = false;
    this._loop = this._run().finally(() => {
      this._loopDone = true;
    });
  }

  /** Immediate presence recovery — called on OS resume (the shell hears
   *  the native wake signal long before any timer notices). */
  async nudge() {
    if (!this.running) return { running: false };
    if (this._backoff || this.runtime.networkWorkPaused?.()) return { running: true }; // quiet on purpose — stay quiet
    try {
      await this._register();
      if (!this.running) return { running: false };
      await this._koinPresence();
      if (this._loopDone) this._startLoop();
      this.onEvent({ type: "worker:nudged-reregistered" });
    } catch { /* unreachable — watchdog keeps retrying */ }
    return { running: true };
  }

  async stop() {
    this._startGeneration++;
    this._registerAbort?.abort();
    this.running = false;
    this._modelDiagnostics.clear();
    this._workAbort?.abort();
    this._networkPauseRelease?.(); this._networkPauseRelease = null;
    this._shadowAbort?.abort();
    clearInterval(this._koinTimer);
    this._koinAbort?.abort();
    clearInterval(this._watchdog);
    this._pollAbort?.abort();
    this.onEvent({ type: "worker:stopped" });
    await this._loop?.catch(() => {});
    await this._runtimeRecovery?.catch(() => {});
    await this._registerGate?.catch(() => {});
    this._loop = null;
  }

  _startHeartbeat() {
    const controller = new AbortController(), signal = AbortSignal.any([controller.signal, this._workAbort?.signal || new AbortController().signal]);
    let pending = false;
    const timer = setInterval(async () => {
      if (!this.running || signal.aborted || pending) return;
      pending = true;
      try {
        const token = this.token, requestSignal = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
        const response = await fetch(`${this.schedulerUrl}/worker/heartbeat?token=${token}`, {
          method: "POST", headers: { connection: "close" }, signal: requestSignal,
        });
        await response.body?.cancel();
        // A late reply for an already replaced token must not rotate it again.
        if (response.status === 401 && this.running && !requestSignal.aborted && token === this.token) await this._register(requestSignal);
      } catch { /* unreachable — the next bounded heartbeat retries */ }
      finally { pending = false; }
    }, 25000);
    timer.unref?.();
    return () => { clearInterval(timer); controller.abort(); };
  }

  async _recoverRuntime() {
    if (this._runtimeRecovery) return this._runtimeRecovery;
    if (!this.running || !this.fundedOnly || !this.modelPins || this._executing || this._backoff || this.runtime.networkWorkPaused?.() ||
        typeof this.runtime.acquireFor !== "function" || Date.now() < (this._runtimeRetryAt || 0)) return;
    const idle = () => {
      const status = this.runtime.status?.();
      return status && !status.loading && !status.runtime?.running && !status.inference?.activeAlias && !(status.inference?.queued > 0) ? status : null;
    };
    const status = idle(); if (!status) return;
    const model = [status.activeAlias, this.preferredModel, ...Object.keys(this.modelPins)].find(id => id && this._modelOffered(id));
    if (!model) return;
    const controller = this._runtimeRecoveryAbort = new AbortController(), generation = this._startGeneration, address = this.address;
    const deadline = Date.now() + 120000, signal = AbortSignal.any([controller.signal, this._workAbort?.signal || new AbortController().signal, AbortSignal.timeout(120000)]);
    const current = () => {
      signal.throwIfAborted();
      if (!this.running || this._startGeneration !== generation || this.address !== address || this._backoff || this.runtime.networkWorkPaused?.()) throw Error("Provider recovery stopped");
      this._assertModelOffered({ model });
    };
    this._runtimeRetryAt = Date.now() + 60000;
    this._runtimeRecovery = Promise.resolve().then(async () => {
      let admission, hold, stopHeartbeat, aborted, accepting = true, diagnostic;
      try {
        current(); admission = await this.runtime.acquireNetworkWork?.(signal); current();
        if (!idle()) return;
        // Successful polls alone cannot heal an exited engine: qualified
        // capacity receives no paid job until a fresh ready report arrives.
        // Recover between polls so no assigned job is interrupted or resent.
        this._executing = true; stopHeartbeat = this._startHeartbeat();
        diagnostic = { model, code: "runtime_unavailable", at: Date.now() };
        this._modelDiagnostics.set(model, diagnostic);
        this.onEvent({ type: "worker:runtime-recovering", model });
        const cancelled = new Promise((_, reject) => { aborted = () => reject(signal.reason); signal.addEventListener("abort", aborted, { once: true }); });
        const acquiring = Promise.resolve().then(() => { current(); return this.runtime.acquireFor(model, { signal }); }).then(lease => {
          if (!accepting || signal.aborted) { lease.release(); throw signal.reason || Error("Provider recovery stopped"); }
          return lease;
        });
        hold = await Promise.race([acquiring, cancelled]); current();
        const ready = this.runtime.status?.();
        if (ready?.activeAlias !== model || ready.loading || !ready.runtime?.running) throw Error("Prepared model is not ready");
        this.stats.runtimeRecoveries = (this.stats.runtimeRecoveries || 0) + 1;
        if (this._modelDiagnostics.get(model) === diagnostic) this._modelDiagnostics.delete(model);
        this.onEvent({ type: "worker:runtime-recovered", model });
        // Network confirmation still comes from the service, never this load.
        await this._koinPresence().catch(() => {});
      } catch (error) {
        if (this.running && generation === this._startGeneration && address === this.address && !this._backoff && !this.runtime.networkWorkPaused?.()) {
          this._runtimeRetryAt = Date.now() + 60000;
          this._modelDiagnostics.set(model, { model, code: ProviderDiagnostics.code("loading", error, deadline), at: Date.now() });
          this.onEvent({ type: "worker:runtime-recovery-failed", model });
        } else if (this._modelDiagnostics.get(model) === diagnostic) this._modelDiagnostics.delete(model);
      } finally {
        accepting = false; signal.removeEventListener("abort", aborted);
        hold?.release(); stopHeartbeat?.(); admission?.release(); this._executing = false;
      }
    }).finally(() => {
      if (this._runtimeRecoveryAbort === controller) this._runtimeRecoveryAbort = null;
      this._runtimeRecovery = null;
    });
    return this._runtimeRecovery;
  }

  _modelOffered(model) {
    if (this.models?.catalog?.aliases?.[model]?.localOnly) return false;
    if (!this.modelPins) return true;
    const alias = this.models?.catalog?.aliases?.[model], pack = this.models?.catalog?.packages?.[alias?.package];
    return !!alias && !alias.custom && !alias.dev && !pack?.custom && !this.models.quarantineOf?.(alias.package) &&
      !!this.modelPins[model] && this.modelPins[model] === pack?.sha256 && this.models.packageStatus?.(alias.package)?.status === "ready";
  }

  _assertModelOffered(job) {
    if (!this._modelOffered(job?.model)) throw Error("This model is not selected and available for sharing");
  }

  async _koinPresence() {
    if (!this.running || !this._koinAvailable) return;
    if (this._koinSending) { this._koinPresencePending = true; return; }
    this._koinSending = true;
    this._koinAbort = new AbortController();
    try {
      const status = this.runtime?.status?.();
      const alias = status?.activeAlias;
      const definition = this.models?.catalog?.aliases?.[alias];
      const pack = this.models?.catalog?.packages?.[definition?.package];
      const allowed = !!definition && !definition.custom && !definition.dev && !alias.startsWith("dev-") && /^[a-f0-9]{64}$/.test(pack?.sha256 || "") && this._modelOffered(alias);
      const report = { schema: 1, session: this._koinSession, sequence: ++this._koinSequence,
        at: Date.now(), model: allowed ? alias : "", modelHash: allowed ? pack.sha256 : "",
        ready: !!(allowed && status.runtime?.running && !status.loading && !this._backoff && !this.runtime.networkWorkPaused?.()) };
      const signature = this.providerSigner ? await this.providerSigner.presence(report) : await this.wallet.signHash(presenceHash(this.address, this.schedulerUrl, report));
      if (!this.running) return;
      const response = await fetch(`${this.schedulerUrl}/koin/presence`, {
        method: "POST", headers: { "content-type": "application/json", connection: "close" },
        signal: AbortSignal.any([this._koinAbort.signal, AbortSignal.timeout(4000)]),
        body: JSON.stringify({ address: this.address, report, signature }),
      });
      return response.ok;
    } finally {
      this._koinSending = false;
      if (this._koinPresencePending) {
        this._koinPresencePending = false;
        queueMicrotask(() => this._koinPresence().catch(() => {}));
      }
    }
  }

  async _prepareQualification(job, onStage = () => {}) {
    if (!this.providerSigner || !this.qualificationTarget || !this.modelPins) throw Error("Scoped model preparation is unavailable");
    this._assertModelOffered(job);
    const checked = require("./koin-network/qualification-protocol").validatePreparation(job, this.models?.catalog, require("./koin-network/catalog-extension").target(this.qualificationTarget,this.catalogExtension,job.challenge?.model || job.model));
    if (typeof this.runtime.acquireFor !== "function") throw Error("Model preparation requires a managed runtime lease");
    this._executing = true; this._shadowAbort = new AbortController();
    const signal = AbortSignal.any([this._shadowAbort.signal, this._workAbort?.signal || new AbortController().signal,
      AbortSignal.timeout(Math.max(1, checked.expiresAt - Date.now()))]);
    const current = () => { signal.throwIfAborted(); if (!this.running || this._backoff) throw Error("Provider preparation stopped"); this._assertModelOffered(checked); };
    current(); onStage("preparing"); this.onEvent({ type: "worker:model-warming", model: checked.model });
    let hold, accepting = true, aborted;
    const cancelled = new Promise((_, reject) => { aborted = () => reject(signal.reason); signal.addEventListener("abort", aborted, { once: true }); });
    // Runtime loading is shared with local Chat. Stop must release any late
    // lease without terminating another local caller's engine or advertising
    // readiness after this provider request has expired.
    const acquiring = Promise.resolve().then(() => { current(); return this.runtime.acquireFor(checked.model, { signal }); }).then(lease => {
      if (!accepting || signal.aborted) { lease.release(); throw signal.reason || Error("Provider preparation stopped"); }
      return lease;
    });
    try {
      hold = await Promise.race([acquiring, cancelled]); current();
      for (;;) {
        current();
        const status = this.runtime.status?.();
        if (status?.activeAlias !== checked.model || status.loading || !status.runtime?.running || status.runtime.kind !== "llamacpp") throw Error("Prepared model is not ready");
        if (await this._koinPresence()) { current(); return; }
        // Signed presence is rate limited independently of model loading.
        // Wait within this preparation's original deadline rather than
        // repeatedly asking the scheduler to reload an already resident model.
        await new Promise((resolve, reject) => {
          const stop = () => { clearTimeout(timer); signal.removeEventListener("abort", stop); reject(signal.reason); };
          const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, Math.min(10000, Math.max(1, checked.expiresAt - Date.now())));
          signal.addEventListener("abort", stop, { once: true }); if (signal.aborted) stop();
        });
      }
    } finally { accepting = false; signal.removeEventListener("abort", aborted); hold?.release(); }
  }

  async _run() {
    while (this.running) {
      // Courtesy backoff: no polling at all — an assigned job on a machine
      // whose owner needs it would either contend (the thing this exists to
      // prevent) or strike the lease. Short sleeps so stop and resume are
      // both prompt.
      if (this._backoff) {
        await new Promise((res) => setTimeout(res, 5000));
        continue;
      }
      // Diagnostic admission drains existing assigned work without cancelling
      // it, and blocks this next poll until the local check has released it.
      let admission;
      try {
        await this._recoverRuntime();
        if (!this.running || this._backoff) continue;
        try { admission = await this.runtime.acquireNetworkWork?.(this._workAbort?.signal); }
        catch (error) { if (!this.running || this._workAbort?.signal.aborted) break; throw error; }
        if (!this.running || this._backoff) continue;
        let job = null, idleTimer, idleExpired = false;
        try {
          this._pollAbort = new AbortController();
          const pollStarted = performance.now();
          // Public prepaid jobs do not wake the older scheduler's parked legacy
          // poll. Refresh that idle request without waiting its full twenty
          // seconds. Once headers arrive, keep the normal body deadline so an
          // assigned job's response is never cut short by the idle timer.
          const idle = new AbortController();
          if (this.idlePollMs < 45000) idleTimer = setTimeout(() => { idleExpired = true; idle.abort(); }, this.idlePollMs);
          const r = await fetch(`${this.schedulerUrl}/worker/next-job?token=${this.token}`, {
            // Fresh TCP per request: NAT/routers silently drop idle pooled
            // connections and Node's pool then serves the corpse to every
            // later request — the node "goes offline" on an awake machine
            // and never heals (field finding, the day's final boss).
            headers: { connection: "close" },
            signal: AbortSignal.any([AbortSignal.timeout(45000), this._pollAbort.signal, idle.signal]),
          });
          clearTimeout(idleTimer);
          if (r.status === 200) {
            this.stats.lastPollOkAt = new Date().toISOString();
            this.stats.lastError = null;
            job = (await r.json()).job;
          } else if (r.status === 401) {
            // The scheduler restarted (redeploy) and forgot our token: register
            // again and carry on — earning must survive scheduler restarts.
            await this._register();
            this.onEvent({ type: "worker:reregistered", scheduler: this.schedulerUrl });
            continue;
          } else if (r.status !== 204) {
            // Unexpected status (5xx, proxy error page): don't hot-spin on it.
            this.stats.lastError = `scheduler answered ${r.status} — retrying`;
            await new Promise((res) => setTimeout(res, 3000));
            continue;
          } else {
            this.stats.lastPollOkAt = new Date().toISOString();
            this.stats.lastError = null;
          }
          if (!job) {
            // Scoped providers return an immediate 204 when no paid or
            // qualification work is due; older replies may return a null job.
            // Space these successful idle requests by one second;
            // a real long poll already supplies that wait. Release admission
            // so a local check or model-selection drain is not held by idle.
            const remaining = Math.max(0, Math.min(1000, 1000 - (performance.now() - pollStarted)));
            if (remaining > 0 && this.running && !this._backoff) {
              admission?.release(); admission = null;
              await new Promise(resolve => {
                const signal = this._pollAbort.signal;
                const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
                const timer = setTimeout(done, remaining);
                signal.addEventListener("abort", done, { once: true }); if (signal.aborted) done();
              });
            }
          }
        } catch {
          // Stop aborts the idle poll; anything else is the scheduler being
          // unreachable — back off, keep trying while enabled.
          if (!this.running) break;
          if (idleExpired && !this._pollAbort.signal.aborted) continue;
          this.stats.lastError = "scheduler unreachable — retrying";
          await new Promise((res) => setTimeout(res, 3000));
          continue;
        } finally { clearTimeout(idleTimer); }
        if (!job || !this.running) continue;
        let qualificationStage = ["koin-provider-prepare", "koin-provider-qualification"].includes(job.type) ? "validating" : null;

        // Heartbeat while executing: generation and model switching take
        // minutes, no polls happen meanwhile, and a silent worker used to
        // fall off the scheduler's live roster mid-job — consumers saw
        // "no providers" precisely when the provider was working hardest.
        const stopHeartbeat = this._startHeartbeat();
        try {
          if (job.type === "koin-provider-prepare") { await this._prepareQualification(job, stage => { qualificationStage = stage; }); continue; }
          this.providerSigner?.assign(job);
          if (job.type === "koin-provider-qualification") {
            if (!this.qualificationTarget) throw Error("Automatic qualification is not enabled for this connection");
            this._assertModelOffered(job.challenge);
            const qualification = require("./koin-network/qualification-protocol"), P = require("./koin-network/job-protocol");
            const checked = qualification.validate(job, this.models?.catalog, require("./koin-network/catalog-extension").target(this.qualificationTarget,this.catalogExtension,job.challenge?.model || job.model));
            this._executing = true; this._shadowAbort = new AbortController();
            const result = await require("./koin-network/shadow-worker").executeShadow({ job: checked.challenge, catalog: this.models?.catalog, runtime: this.runtime, signal: this._shadowAbort.signal,
              requireComplete: true,
              onStage: stage => { qualificationStage = stage; } });
            this._shadowAbort.signal.throwIfAborted(); if (!this.running) throw Error("Provider qualification stopped");
            qualificationStage = "reporting";
            const signature = this.providerSigner ? await this.providerSigner.qualification(job, P.hash(result.output)) : await this.wallet.signHash(qualification.resultHash(checked, P.hash(result.output)));
            this._shadowAbort.signal.throwIfAborted(); if (!this.running) throw Error("Provider qualification stopped");
            const value = await require("./koin-network/qualification-result").submitQualificationResult({
              url: `${this.schedulerUrl}/koin/provider/qualification/result?token=${this.token}`,
              body: { jobId: checked.challenge.id, output: result.output, signature }, signal: this._shadowAbort.signal });
            this._modelDiagnostics.delete(checked.challenge.model);
            this.stats.qualification = value.qualification;
            this.onEvent({ type: "worker:qualification", qualification: value.qualification });
            continue;
          }
          const t0 = Date.now();
          const funded = ["koin-funded-rehearsal-chat", "koin-mainnet-pilot-chat"].includes(job.type);
          const wire = funded && require("./koin-network/payment-network").protocol(job.target);
          const shadow = funded || job.type === "koin-shadow-chat";
          // Post generation deltas as they're produced — the consumer's
          // words appear live instead of arriving as one block. Batched
          // (~4/s) so a fast model doesn't turn into HTTP spam.
          let deltaBuf = "";
          let lastPost = 0;
          const postDelta = (text, force) => {
            if (shadow) return;
            deltaBuf += text;
            const now = Date.now();
            if (!deltaBuf || (!force && now - lastPost < 250)) return;
            const chunk = deltaBuf;
            deltaBuf = "";
            lastPost = now;
            fetch(`${this.schedulerUrl}/worker/chunk?token=${this.token}`, {
              method: "POST",
              headers: { "content-type": "application/json", connection: "close" },
              body: JSON.stringify({ jobId: job.id, delta: chunk }),
            }).catch(() => {});
          };
          this._executing = true;
          let sequence = 0;
          const postPrefix = async output => {
            if (!funded || !job.stream || !this.running) throw Error("Metered stream stopped");
            const next = sequence + 1;
            const signature = this.providerSigner ? await this.providerSigner.chunk(job, output, next) : await this.wallet.signHash(require("./koin-network/funded-protocol").fundedChunkHash(job.target, job, output, next));
            const response = await fetch(`${this.schedulerUrl}${wire.prefix}chunk?token=${this.token}`, {
              method: "POST", headers: { "content-type": "application/json", connection: "close" },
              body: JSON.stringify({ jobId: job.id, output, signature, sequence: next }),
              signal: AbortSignal.any([AbortSignal.timeout(10000), this._shadowAbort.signal]),
            });
            const value = await response.json();
            if (!response.ok || value.accepted !== true || value.sequence !== next || value.mode !== wire.mode || value.paymentsEnabled !== wire.paymentsEnabled)
              throw Error(value.error || "Metered stream was not accepted");
            sequence = next;
          };
          const { output, usage } = await this._execute(job, (d) => postDelta(d, false), postPrefix);
          postDelta("", true); // flush the tail
          // §51 CU groundwork: generation speed is the capability signal —
          // completion tokens over wall time (prefill is folded in; the
          // scheduler treats it as provider-reported, like usage).
          const ms = Math.max(1, Date.now() - t0);
          const perf = { ms, tokPerSec: +((usage.completion_tokens / (ms / 1000)) || 0).toFixed(2) };
          const hash = funded ? require("./koin-network/funded-protocol").fundedResultHash(job.target, job, output) : shadow
            ? require("./koin-network/job-protocol").resultHash(job.quote.domain, job.id, job.attempt, job.quote.hash, output)
            : crypto.createHash("sha256").update(`${job.id}|${output}`).digest();
          if (shadow && !this.running) throw Error("Shadow worker stopped");
          const signature = this.providerSigner ? await this.providerSigner.result(job, output) : await this.wallet.signHash(hash);
          const resultRoute = funded ? wire.prefix + "result" : shadow ? "/koin/shadow/jobs/result" : "/worker/result";
          const res = await fetch(`${this.schedulerUrl}${resultRoute}?token=${this.token}`, {
            method: "POST",
            headers: { "content-type": "application/json", connection: "close" },
            body: JSON.stringify({ jobId: job.id, output, usage, perf, signature }),
            ...(shadow ? { signal: AbortSignal.any([AbortSignal.timeout(10000), this._shadowAbort.signal]) } : {}),
          });
          const jr = await res.json();
          if (shadow) {
            if (!res.ok || jr.mode !== (funded ? wire.mode : "shadow") || jr.paymentsEnabled !== (funded ? wire.paymentsEnabled : false) || jr.accepted !== true) throw Error(jr.error || "Shadow result was not accepted");
            const counter = funded ? (wire.paymentsEnabled ? "mainnetPilotJobsDone" : "fundedRehearsalJobsDone") : "shadowJobsDone";
            this.stats[counter] = (this.stats[counter] || 0) + 1;
            this.onEvent({ type: funded ? (wire.paymentsEnabled ? "worker:mainnet-pilot-job-done" : "worker:funded-rehearsal-job-done") : "worker:shadow-job-done", jobId: job.id });
            continue;
          }
          this.stats.jobsDone += 1;
          this.stats.lastJobAt = new Date().toISOString();
          if (jr.accepted) this.stats.receiptsAccepted += 1;
          this.onEvent({ type: "worker:job-done", jobId: job.id, accepted: !!jr.accepted });
        } catch (e) {
          const model = job.type === "koin-provider-prepare" ? job.model : job.challenge?.model;
          if (qualificationStage && this.running && !this._backoff && this.modelPins?.[model] && this._modelOffered(model) && this._diagnosticAddress === this.address) {
            this._modelDiagnostics.set(model, { model, code: ProviderDiagnostics.code(qualificationStage, e,
              job.type === "koin-provider-prepare" ? job.expiresAt : job.challenge?.deadline), at: Date.now() });
          }
          this.stats.lastError = `last job failed: ${String(e.message)}`;
          this.onEvent({ type: "worker:job-failed", jobId: job.id, message: String(e.message) });
        } finally {
          this.providerSigner?.release();
          this._executing = false;
          this._shadowAbort = null;
          stopHeartbeat();
        }
      } finally { admission?.release(); }
    }
  }

  /** §31: only approved profiles execute — anything else is refused. */
  async _execute(job, onDelta, onPrefix) {
    this._assertModelOffered(job);
    if (this.fundedOnly && !["koin-funded-rehearsal-chat", "koin-mainnet-pilot-chat"].includes(job.type)) throw Error("This Test worker accepts only funded Test requests");
    if (["koin-shadow-chat", "koin-funded-rehearsal-chat", "koin-mainnet-pilot-chat"].includes(job.type)) {
      if (job.type === "koin-mainnet-pilot-chat") {
        if (!this.koinMainnetPilotJobs || JSON.stringify(require("./koin-network/session-delegation").target(job.target)) !== JSON.stringify(require("./koin-network/catalog-extension").target(this.koinMainnetTarget,this.catalogExtension,job.model))) throw Error("Mainnet job differs from the explicitly configured worker target");
      } else if (job.type === "koin-funded-rehearsal-chat" ? !this.koinFundedRehearsalJobs : !this.koinShadowJobs) throw Error("Shadow jobs require explicit opt-in");
      this._shadowAbort = new AbortController();
      return require("./koin-network/shadow-worker").executeShadow({ job, catalog: this.models?.catalog,
        runtime: this.runtime, signal: this._shadowAbort.signal, onChunk: onPrefix });
    }
    if (job.type !== "inference-eval" && job.type !== "chat") {
      throw new Error(`Unapproved job type: ${job.type}`);
    }
    // Cold engine swap ahead: acquiring a NON-resident model blocks through
    // the whole load (A40 field report: 166s cold for a 32B vs a 60s eval
    // lease — 8 timeout strikes with zero failed challenges). Tell the
    // scheduler BEFORE we go quiet so the lease gets a one-time warming
    // grace instead of blaming honest hardware. Fire-and-forget: an old
    // scheduler 404s and everything behaves exactly as before.
    if (this.runtime.activeAlias !== undefined && this.runtime.activeAlias !== job.model) {
      this.onEvent({ type: "worker:model-warming", jobId: job.id, model: job.model });
      fetch(`${this.schedulerUrl}/worker/warming?token=${this.token}`, {
        method: "POST",
        headers: { "content-type": "application/json", connection: "close" },
        body: JSON.stringify({ jobId: job.id }),
      }).catch(() => {});
    }
    // Hold the engine for the whole stream: a job for another model class
    // switching engines mid-generation is what cut network answers off.
    const hold = this.runtime.acquireFor
      ? await this.runtime.acquireFor(job.model)
      : { endpoint: await this.runtime.ensure(job.model), release: () => {} };
    try {
      return await this._executeOn(hold.endpoint, job, onDelta);
    } finally {
      hold.release();
    }
  }

  async _executeOn(endpoint, job, onDelta) {
    const served = this.runtime.servedModelName?.() ?? job.model;
    // chat = a relayed consumer request (§46.5); eval = protocol-funded (§16).
    const messages = job.type === "chat" && Array.isArray(job.messages)
      ? job.messages
      : [{ role: "user", content: job.prompt }];
    const r = await fetch(`${endpoint}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: served,
        temperature: job.type === "chat" ? 0.7 : 0,
        max_tokens: job.type === "chat" ? 512 : 128,
        messages,
        // Stream from the engine so deltas can flow to the consumer live;
        // usage arrives in the final chunk (llama.cpp and Ollama both send
        // it) with a character-estimate fallback.
        stream: true,
      }),
    });
    if (!r.ok) throw new Error(`inference failed: HTTP ${r.status}`);
    // Engines that ignore stream:true answer plain JSON — take it whole.
    if (!(r.headers.get("content-type") || "").includes("text/event-stream")) {
      const j = await r.json();
      const whole = j.choices?.[0]?.message?.content ?? "";
      if (whole) onDelta?.(whole);
      return {
        output: whole,
        usage: {
          prompt_tokens: Number(j.usage?.prompt_tokens ?? 0),
          completion_tokens: Number(j.usage?.completion_tokens ?? 0),
        },
      };
    }
    let output = "";
    let usage = null;
    let buf = "";
    const decoder = new TextDecoder();
    for await (const chunk of r.body) {
      buf += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6).trim();
          if (data === "[DONE]") continue;
          try {
            const j = JSON.parse(data);
            const d = j.choices?.[0]?.delta?.content || "";
            if (d) {
              output += d;
              onDelta?.(d);
            }
            if (j.usage) usage = j.usage;
          } catch {
            /* keep-alive frame */
          }
        }
      }
    }
    // Usage travels with the result — the network meters AI tokens (§14).
    // Engines that omit stream usage get a conservative char/4 estimate.
    return {
      output,
      usage: {
        prompt_tokens: Number(usage?.prompt_tokens ?? Math.ceil(JSON.stringify(messages).length / 4)),
        completion_tokens: Number(usage?.completion_tokens ?? Math.ceil(output.length / 4)),
      },
    };
  }
}

module.exports = { Worker };
