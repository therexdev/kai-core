"use strict";
const { isPrepaid, isUsd } = require("../core/lib/koin-network/product");
const crypto = require("crypto"), P = require("../core/lib/koin-network/job-protocol");
const { ChatFlow, request } = require("./koin-chat-flow"), { fundedResultHash } = require("../core/lib/koin-network/funded-protocol");
const { testDomain } = require("../core/lib/koin-network/payment-mode"), { protocol } = require("../core/lib/koin-network/payment-network");
const Models = require("./credit-models");
const price = (t, input, output) => String((BigInt(input) * BigInt(t.inputAtomsPerMillion) + BigInt(output) * BigInt(t.outputAtomsPerMillion) + 999999n) / 1000000n);
const readActions = new Set(["models", "network", "capabilities", "estimate", "status", "result"]);
const transientStatuses = new Set([408, 502, 503, 504, 520, 522, 524]);
const transportCodes = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const operation = action => ({ models: "refreshing model availability", network: "checking network providers", capabilities: "checking network capabilities",
  estimate: "estimating request credits", status: "checking your credit balance", result: "recovering the saved reply", chat: "requesting the model reply" })[action] || "contacting the credit service";
const retryableRead = error => error.code === "credit-read-timeout" || error.code === "credit-request-unavailable" || error.code === "credit-response-interrupted" ||
  error.code === "credit-response-invalid" && transientStatuses.has(error.status);
function retryDelay(response) {
  const value = response.headers?.get?.("retry-after");
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const milliseconds = Date.parse(value) - Date.now();
  return Number.isFinite(milliseconds) ? Math.max(0, milliseconds) : 0;
}
function responseError(response, action) {
  const status = response.status, timedOut = [408, 504, 524].includes(status);
  return Object.assign(Error(`The network ${timedOut ? "gateway timed out" : "returned an invalid response"} (HTTP ${status}) while ${operation(action)}. ${action === "chat" ? "Your request record was kept for recovery." : "Try again shortly."}`),
    { code: "credit-response-invalid", status, action, retryAfterMs: retryDelay(response), safeToRetry: false });
}
function responseJson(text, response, action) {
  try { const value = JSON.parse(text); if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(); return value; }
  catch { throw responseError(response, action); }
}
function interrupted(response, action, body, cause) {
  return Object.assign(Error(action === "chat"
    ? "The network connection closed before the reply finished. The request record was kept for recovery."
    : `The network connection closed while ${operation(action)}. Try again shortly.`, { cause }),
    { code: "credit-response-interrupted", status: response.status, action, safeToRetry: false, ...(body.requestId ? { requestId: body.requestId } : {}) });
}
async function* responseParts(response, action, body, signal) {
  try { for await (const part of response.body) { signal.throwIfAborted(); yield part; } }
  catch (cause) { signal.throwIfAborted(); throw interrupted(response, action, body, cause); }
}
const incomplete = answer => answer.koin.state === "streaming" || answer.koin.receipt.sequence !== undefined;
function requireComplete(answer, value) {
  if (value.stream === false && incomplete(answer)) throw Object.assign(Error("The network response ended before the provider finished. The verified partial reply is saved for recovery."),
    { code: "credit-response-incomplete", requestId: answer.id, safeToRetry: false });
  return answer;
}
// Only the private main-process IPC owns credentials and these requests.
class PrepaidChat extends ChatFlow {
  constructor(options) {
    super(options); this.clock = options.clock || Date.now; this.access = options.access; this.fetch = options.fetchImpl || fetch;
    this.readTimeoutMs = options.readTimeoutMs ?? 10000;
    this.providerWallets = options.providerWallets; this.enforcedProviderWallets = options.enforcedProviderWallets;
    const d = this.config.deployment;
    if (!isPrepaid(d)) throw Error("Prepaid account required");
    this.product = d.product;
    this.target = { chainId: d.chainId, credits: d.credits, creditsHash: d.creditsHash, domain: testDomain(d, this.config.schedulerUrl), policyHash: this.config.policyHash };
  }
  async call(action, body = {}, signal = AbortSignal.timeout(10000), onCompletion) {
    // Only repeat reads of the same inputs. In particular, never replay chat,
    // purchases, reservations, cancellation or acknowledgements on a 5xx.
    // A result lookup refers to one existing job; it cannot create another.
    const read = readActions.has(action) && (action !== "result" || /^[a-f0-9]{64}$/.test(body.requestId || ""));
    if (!read) return this.callOnce(action, body, signal, onCompletion);
    const input = structuredClone(body);
    for (let attempt = 0; attempt < 3; attempt++) {
      signal.throwIfAborted();
      const timeout = AbortSignal.timeout(this.readTimeoutMs), current = AbortSignal.any([signal, timeout]);
      try { return await this.callOnce(action, input, current, onCompletion); }
      catch (cause) {
        signal.throwIfAborted();
        const error = timeout.aborted ? Object.assign(Error(`The network check timed out while ${operation(action)}. Try again shortly.`, { cause }),
          { code: "credit-read-timeout", action, safeToRetry: false }) : cause;
        error.attempts = attempt + 1;
        const wait = Math.max(attempt === 0 ? 500 : 1500, error.retryAfterMs || 0);
        if (attempt === 2 || !retryableRead(error) || wait > 10000) throw error;
        try { await this.wait(wait, signal); }
        catch (error) { signal.throwIfAborted(); throw error; }
      }
    }
  }
  async callOnce(action, body, signal, onCompletion) {
    signal.throwIfAborted();
    const a = this.access.authorize(this.config.schedulerUrl, signal);
    const selectedOwner = a.owner || this.config.owner;
    const route = action === "chat" ? "/consume/chat/completions" : "/koin/prepaid/" + action;
    const request = { method: "POST", redirect: "error", signal,
      headers: { "content-type": "application/json", ...(action === "chat" ? { "x-kai-credit-stream": "keepalive-v1" } : {}), ...(action === "models" ? { ...require("../core/lib/koin-network/catalog-extension").headers(this.config), "x-kai-managed-catalog": require("../core/lib/koin-network/managed-protocol").policyHash } : {}) }, body: JSON.stringify({ ...body, sessionToken: a.sessionToken,
        ...(isUsd(this.product) ? { creditWallet: /^account-[a-f0-9]{64}$/.test(selectedOwner) ? null : selectedOwner } : {}) }) };
    let response;
    try { response = await this.fetch(this.config.schedulerUrl + route, request); }
    catch (cause) {
      signal.throwIfAborted();
      if (!transportCodes.has(cause.code) && !transportCodes.has(cause.cause?.code)) throw cause;
      throw Object.assign(Error(`The network connection failed while ${operation(action)}. ${action === "chat" ? "Your request record was kept for recovery." : "Try again shortly."}`, { cause }),
        { code: "credit-request-unavailable", action, safeToRetry: false });
    }
    if (response.status === 401 || response.status === 403) {
      // Retire only this rejected free-session bearer. The stable installation
      // identity, its allowance and saved request ID remain unchanged. A caller
      // may repeat a read, but must never blindly repeat a chat/payment here.
      this.access.invalidate?.(a);
      await response.body?.cancel?.().catch(() => {});
      throw Object.assign(Error("Network access expired. Reconnecting securely."), { code: "credit-access-expired", status: response.status });
    }
    if (transientStatuses.has(response.status)) {
      await response.body?.cancel?.().catch(() => {});
      throw responseError(response, action);
    }
    if (action === "chat" && response.ok && (response.headers.get("content-type") || "").includes("text/event-stream")) {
      let buffer = "", last, done = false, frames = 0; const decoder = new TextDecoder(), wire = protocol(this.target);
      for await (const part of responseParts(response, action, body, signal)) {
        signal.throwIfAborted(); this.access.authorize(this.config.schedulerUrl, signal);
        buffer += decoder.decode(part, { stream: true });
        if (Buffer.byteLength(buffer) > 1600000) throw Error("Credit stream frame too large");
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          // Standard SSE comments keep an idle gateway connection open. They
          // are never model output and cannot satisfy completion or billing.
          if (frame.split("\n").every(line => line.startsWith(":"))) continue;
          if (!frame.startsWith("data: ")) throw Error("Invalid credit stream frame");
          const data = frame.slice(6); if (data === "[DONE]") { done = true; continue; }
          if (done || ++frames > 4098) throw Error("Invalid credit stream sequence");
          const value = responseJson(data, response, action);
          if (!value.ok) throw Error(value.error || "Network stream interrupted");
          if (value.product !== this.product || value.mode !== wire.mode || value.paymentsEnabled !== wire.paymentsEnabled) throw Error("Credit stream identity changed");
          await onCompletion?.(value.completion); last = value;
        }
      }
      if (!done || !last || buffer.trim()) throw interrupted(response, action, body);
      return last;
    }
    let size = 0; const parts = [];
    for await (const part of responseParts(response, action, body, signal)) { signal.throwIfAborted(); size += part.length; if (size > (action === "image-generation" ? 8*1024*1024 : 1600000)) throw Error("Credit response too large"); parts.push(part); }
    const value = responseJson(Buffer.concat(parts).toString("utf8"), response, action), wire = protocol(this.target);
    this.access.authorize(this.config.schedulerUrl, signal);
    if (value.product !== this.product || value.mode !== wire.mode || value.paymentsEnabled !== wire.paymentsEnabled || value.owner && value.owner !== this.config.owner) throw Error("Credit account identity changed");
    if (!response.ok || value.ok !== true) throw Error(value.error || "The network is unavailable. Please try again.");
    if (action === "capabilities") this.providerDeviceProof = value.capabilities?.providerDeviceProof === 1;
    return value;
  }
  input(value, record) {
    if (record?.tariffs) this.approvedTariffs = Models.approvedTariffs(record.tariffs, this.config);
    return request(value, this.config, this.approvedTariffs);
  }
  async models(signal) {
    if (!isUsd(this.product)) return null;
    const excluded = this.excludedProviders();
    let catalog;
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      // Independent read-only snapshots share one account identity. Fetch both
      // together, then validate at receipt time so neither expires waiting for
      // the other. Only an expired observation gets a bounded read retry.
      const [response, network] = await Promise.all([
        this.call("models", {}, signal), this.providerWallets ? this.call("network", {}, signal) : null
      ]);
      try {
        const now = this.clock();
        catalog = Models.catalog(response.catalog, this.config, now);
        if (this.providerWallets) catalog = require("./credit-network-eligibility").consumerCatalog(catalog, network.network, excluded, now, this.enforcedProviders());
        break;
      } catch (error) {
        if (error.code !== "network-models-stale" || attempt === 2) throw error;
      }
    }
    if (JSON.stringify(excluded) !== JSON.stringify(this.excludedProviders())) throw Error("Your network identity changed. Refresh models before sending.");
    this.modelCatalog = catalog; this.modelProviderIdentity = JSON.stringify(excluded);
    this.approvedTariffs = this.modelCatalog.tariffs;
    return structuredClone(this.modelCatalog);
  }
  excludedProviders() { return require("./credit-network-eligibility").wallets([this.config.owner, ...(this.providerWallets?.() || [])]); }
  enforcedProviders() { return require("./credit-network-eligibility").wallets([this.config.owner, ...(this.enforcedProviderWallets?.() || [])]); }
  async network(signal) {
    const excluded = this.excludedProviders(), result = await this.call("network", {}, signal);
    if (!this.providerWallets) return result;
    const network = require("./credit-network-eligibility").consumerNetwork(result.network, excluded, this.clock(), this.enforcedProviders());
    if (JSON.stringify(excluded) !== JSON.stringify(this.excludedProviders())) throw Error("Your network identity changed. Refresh network status.");
    return { ...result, network };
  }
  available(model) {
    if (!isUsd(this.product)) return;
    if (this.providerWallets && this.modelProviderIdentity !== JSON.stringify(this.excludedProviders())) throw Error("Your network identity changed. Refresh models before sending.");
    if (!this.modelCatalog || this.modelCatalog.validUntil <= this.clock())
      throw Object.assign(Error("Network model availability expired. Refresh models and try again."), { code: "network-models-stale", model });
    if (this.modelCatalog?.models.some(m => m.model === model && m.unavailableReason === "self-only"))
      throw Object.assign(Error("This model is only being shared by your own computer or account. Choose Local model, or wait for another network provider."), { code: "network-model-unavailable", model });
    if (this.modelCatalog?.models.some(m => m.model === model && m.unavailableReason === "wallet-connection-required"))
      throw Object.assign(Error("Connect your wallet to network credits before using a network model that this computer also shares, or choose Local model."), { code: "network-model-unavailable", model });
    if (!this.modelCatalog.models.some(m => m.model === model && m.available))
      throw Object.assign(Error(`The network model ${model} is unavailable. Choose an available model or try again shortly`), { code: "network-model-unavailable", model });
  }
  async trackAvailability(operation, signal) {
    const previous = this.read(), attempt = { dispatched: false, recovery: ["pending", "answered"].includes(previous?.state), created: null };
    try { return await operation(attempt); }
    catch (error) {
      // A model-selection retry must never abandon a possibly charged request
      // or a saved answer. Do not infer safety from a server error's wording.
      if (["network-model-unavailable", "network-models-stale"].includes(error.code)) {
        error.safeToRetry = false;
        if (!attempt.dispatched && !attempt.recovery && !signal?.aborted) {
          const current = this.read();
          if (attempt.created) {
            if (current?.id !== attempt.created.id || current.state !== "pending") throw error;
            this.save({ ...current, state: "cancelled" });
          } else if (["pending", "answered"].includes(current?.state)) throw error;
          error.safeToRetry = true;
        }
      }
      throw error;
    }
  }
  async recover(window, signal) {
    const record = this.read();
    if (!record || !["pending", "answered"].includes(record.state) || !record.input) throw Error("No interrupted chat to recover");
    if (!this.storage?.isEncryptionAvailable?.()) throw Error("Unlock secure storage to recover this chat");
    const value = JSON.parse(this.storage.decryptString(Buffer.from(record.input, "base64")));
    if (P.hash(JSON.stringify(this.input(value, record))) !== record.requestHash) throw Error("Saved request changed");
    return { completion: await this.chat(window, value, signal), messages: value.messages };
  }
  recoveryProviders(record) {
    if (record.excludedProviders === undefined) return require("./credit-network-eligibility").wallets([this.config.owner]);
    const checked = require("./credit-network-eligibility").wallets(record.excludedProviders);
    if (!Array.isArray(record.excludedProviders) || checked.length > 65 || JSON.stringify(checked) !== JSON.stringify(record.excludedProviders)) throw Error("Saved provider exclusions changed");
    return checked;
  }
  verify(result, input, id, excludedProviders = this.excludedProviders()) {
    if (require("../core/lib/koin-network/managed-protocol").find(input.model)) return require("./managed-network-answer").verifyManagedAnswer(result, input, id, this.config, this.target, this.clock());
    const jobTarget = require("../core/lib/koin-network/catalog-extension").target(this.target,this.config.catalogExtension,input.model);
    const k = result?.koin, q = k?.quote, r = k?.receipt, output = result?.choices?.[0]?.message?.content;
    if (result?.id !== id || k?.product !== this.product || JSON.stringify(k.target) !== JSON.stringify(jobTarget) ||
        !["ready", "charged", "streaming"].includes(k.state) || r?.product !== this.product || r.job !== id || r.owner !== this.config.owner || r.provider === this.config.owner || excludedProviders.includes(r.provider) ||
        k.session !== P.hash("prepaid-account:" + this.config.owner) || r.quoteHash !== q?.hash || r.outputHash !== P.hash(output || "") ||
        k.receiptHash !== P.hash(JSON.stringify(r))) throw Error("The network answer could not be verified. Retry this message to recover its saved answer.");
    P.validateQuote(q);
    const approved = this.approvedTariffs?.find(t => t.model === input.model);
    const tariffMatches = approved ? JSON.stringify(approved) === JSON.stringify(q.tariff)
      : q.tariff.version === this.config.version && P.hash(JSON.stringify(["KAI-KOIN-SHADOW-TARIFFS-V1", q.tariff])) === this.target.policyHash;
    if (q.domain !== this.target.domain || q.policyHash !== jobTarget.policyHash || q.tariff.model !== input.model ||
        !tariffMatches || q.requestHash !== P.hash(JSON.stringify(input.messages)) || q.maxOutput !== input.maxOutput ||
        r.usage.inputTokens !== q.inputTokens || !Number.isSafeInteger(r.usage.outputTokens) || r.usage.outputTokens < 1 || r.usage.outputTokens > q.maxOutput ||
        r.usage.amount !== price(q.tariff, r.usage.inputTokens, r.usage.outputTokens) || BigInt(r.usage.amount) > BigInt(q.maxCharge)) throw Error("The answer differs from the approved credit price");
    const job = { id, session: k.session, attempt: r.attempt, quote: q };
    const proofHash = r.sequence === undefined ? fundedResultHash(jobTarget, job, output) : require("../core/lib/koin-network/funded-protocol").fundedChunkHash(jobTarget, job, output, r.sequence);
    if (typeof r.signature === "string" && r.signature.startsWith("pd1.")) {
      require("../core/lib/koin-network/provider-device-protocol").verifyAction(r.signature, r.sequence === undefined ? "result" : "chunk", proofHash,
        { schedulerUrl: this.config.schedulerUrl, target: this.target, wallet: r.provider, now: this.clock(), historical: true, completedAt: r.completedAt });
    } else P.signatureMatches(proofHash, r.signature, r.provider);
    return { id, object: "chat.completion", model: "koinos-network", servedModel: input.model,
      // The service's generic "stop" is not a verified end-of-sequence signal.
      // A receipt that consumed the entire approved output budget must expose
      // the limit so callers can explicitly continue instead of truncating.
      choices: [{ index: 0, message: { role: "assistant", content: output }, finish_reason: k.state === "streaming" ? null : r.usage.outputTokens === q.maxOutput ? "length" : "stop" }],
      usage: { prompt_tokens: r.usage.inputTokens, completion_tokens: r.usage.outputTokens, total_tokens: r.usage.inputTokens + r.usage.outputTokens }, costUsd: isUsd(this.product) ? Number(r.usage.amount) / 1e8 : 0,
      koin: { product: this.product, state: k.state, target: jobTarget, session: k.session, quote: q, receipt: r, receiptHash: k.receiptHash } };
  }
  async status(signal) { return this.call("status", {}, signal); }
  async requireCreditPriority(signal) {
    const result = await this.call("capabilities", {}, signal);
    if (result.capabilities?.creditPriority !== true) throw Error("Paid-first is unavailable on this network. Turn it off in Settings to use free credits first.");
  }
  async estimate(value, signal, catalogReady = false) {
    return this.trackAvailability(() => this.estimateRequest(value, signal, catalogReady), signal);
  }
  async estimateRequest(value, signal, catalogReady) {
    if (isUsd(this.product) && !catalogReady) await this.models(signal);
    const input = this.input(value); this.available(input.model);
    if (input.paidFirst) await this.requireCreditPriority(signal);
    const result = await this.call("estimate", { model: input.model, messages: input.messages, max_tokens: input.maxOutput, freeOnly: input.freeOnly === true, ...(input.paidFirst ? { paidFirst: true } : {}), ...(input.runId ? { runId: input.runId } : {}) }, signal);
    const e = result.estimate;
    if (!e || (e.paidFirst === true) !== (input.paidFirst === true) || e.model !== input.model || e.unit !== (isUsd(this.product) ? "USD-1e-8" : "legacy-KOIN-1e-8") || typeof e.allowed !== "boolean" ||
        ![e.maxCharge, e.maxFree, e.maxPaid].every(n => typeof n === "string" && /^(0|[1-9]\d{0,19})$/.test(n)) || BigInt(e.maxFree) + BigInt(e.maxPaid) !== BigInt(e.maxCharge)) throw Error("Credit estimate could not be verified");
    if (this.config.limits?.perJob && BigInt(e.maxCharge) > BigInt(this.config.limits.perJob)) {
      const credits = require("../core/lib/koin-network/purchase-quote").credits;
      throw Error(`This request reserves up to ${credits(e.maxCharge)} credits, above your saved per-request credit limit of ${credits(this.config.limits.perJob)} credits. Reduce the reply length, start a new chat, or choose a lower-cost model.`);
    }
    if (this.providerWallets && !catalogReady) { await this.models(signal); this.available(input.model); }
    return e;
  }
  async chat(window, value, signal) {
    return this.trackAvailability(attempt => this.chatRequest(window, value, signal, attempt), signal);
  }
  async interruptedAnswer(record, input, signal, delivered) {
    const saved = this.read();
    if (saved?.id !== record.id || !["pending", "answered"].includes(saved.state)) return null;
    let answer;
    if (saved.answer) {
      answer = this.verify(JSON.parse(this.storage.decryptString(Buffer.from(saved.answer, "base64"))), input, record.id, this.recoveryProviders(saved));
    }
    if (!answer || incomplete(answer)) {
      // A bounded lookup of the same job can recover a lost final response.
      // Do not call recover()/chat(): those allow a new explicit generation
      // when the old job has no answer. A disconnect does not authorize that.
      let result;
      try { result = await this.call("result", { requestId: record.id }, AbortSignal.any([signal, AbortSignal.timeout(10000)])); }
      catch { signal.throwIfAborted(); return null; }
      if (result.completion) answer = delivered(result.completion);
    }
    if (!answer || incomplete(answer)) return null;
    signal.throwIfAborted();
    await this.call("acknowledge", { requestId: record.id, receiptHash: answer.koin.receiptHash }, AbortSignal.any([signal, AbortSignal.timeout(10000)])).catch(() => {});
    signal.throwIfAborted();
    return answer;
  }
  async chatRequest(window, value, signal, attempt) {
    signal.throwIfAborted();
    if (!this.storage?.isEncryptionAvailable?.()) throw Error("Unlock secure storage to chat");
    let record = this.read(), input, requestHash;
    // A saved response remains verifiable even when the provider is offline or
    // the current catalog cannot be fetched. Its exact policy is pinned here.
    // Reject corrupt saved tariffs separately. A new selection may be absent
    // from a valid older catalog; that is not a recovery match and must be
    // checked against the current approved catalog before any cancellation.
    if (record?.tariffs) this.approvedTariffs = Models.approvedTariffs(record.tariffs, this.config);
    try { input = this.input(value); requestHash = P.hash(JSON.stringify(input)); } catch { /* Validate new requests against the current catalog below. */ }
    const recovering = record && ["pending", "answered"].includes(record.state) && record.requestHash === requestHash;
    if (!recovering) {
      if (isUsd(this.product)) await this.models(signal);
      input = this.input(value); requestHash = P.hash(JSON.stringify(input));
      this.available(input.model);
    }
    if (record && ["pending", "answered"].includes(record.state) && record.requestHash !== requestHash) {
      // A different prompt may proceed. Cancelling an old request cannot undo a
      // charge, and its bounded hold also expires if the cancellation is lost.
      await this.call("cancel", { requestId: record.id }, signal); record = null;
    }
    if (record?.requestHash === requestHash && record.state === "answered") {
      let answer = this.verify(JSON.parse(this.storage.decryptString(Buffer.from(record.answer, "base64"))), input, record.id, this.recoveryProviders(record));
      if (value.stream === false && incomplete(answer)) {
        // A durable stream prefix is not a complete answer. Read the existing
        // job only; never submit another generation to repair a lost frame.
        const old = await this.call("result", { requestId: record.id }, signal);
        if (old.completion) {
          const recovered = this.verify(old.completion, input, record.id, this.recoveryProviders(record));
          if (!recovered.choices[0].message.content.startsWith(answer.choices[0].message.content) ||
              BigInt(recovered.koin.receipt.usage.amount) < BigInt(answer.koin.receipt.usage.amount)) throw Error("Network recovery prefix changed");
          answer = recovered;
          this.save({ ...record, answer: this.storage.encryptString(JSON.stringify(answer)).toString("base64") });
        }
      }
      requireComplete(answer, value);
      // Locally saved delivery survives an acknowledgement response loss.
      await this.call("acknowledge", { requestId: record.id, receiptHash: answer.koin.receiptHash }, signal).catch(() => {});
      return answer;
    }
    if (record?.state === "pending") {
      const old = await this.call("result", { requestId: record.id }, signal);
      if (old.completion) {
        const answer = this.verify(old.completion, input, record.id, this.recoveryProviders(record));
        this.save({ ...record, state: "answered", answer: this.storage.encryptString(JSON.stringify(answer)).toString("base64") });
        requireComplete(answer, value);
        await this.call("acknowledge", { requestId: record.id, receiptHash: answer.koin.receiptHash }, signal).catch(() => {});
        return answer;
      }
      // A new explicit Send after an interruption cancels that unfinished
      // attempt and immediately starts afresh. It cannot charge a late result.
      await this.call("cancel", { requestId: record.id }, signal); record = null;
    }
    if (!record || record.state !== "pending") {
      // A completed recovery lookup may now require a fresh request. Refresh
      // availability before admitting it, preserving the selected model.
      if (isUsd(this.product) && (this.providerWallets || !this.modelCatalog || this.modelCatalog.validUntil <= this.clock())) await this.models(signal);
      const estimate = await this.estimate(value, signal, true);
      if (!estimate.allowed) throw Error(input.freeOnly ? "Free only is on. This request exceeds your available free credits." : "Not enough credits for this request. Buy credits or choose a local model.");
      const credits = require("../core/lib/koin-network/purchase-quote").credits;
      this.progress(`Maximum ${credits(estimate.maxCharge)} credits · ${input.paidFirst ? "purchased first" : "free first"} · up to ${credits(estimate.maxFree)} free / ${credits(estimate.maxPaid)} purchased credits`);
      record = { schema: 1, owner: this.config.owner, deployment: P.hash(JSON.stringify(this.config)), id: crypto.randomBytes(32).toString("hex"),
        session: P.hash("prepaid-account:" + this.config.owner), requestHash, state: "pending", excludedProviders: this.excludedProviders(), ...(this.approvedTariffs ? { tariffs: this.approvedTariffs } : {}), maxPaid: estimate.maxPaid, costEstimate: estimate, input: this.storage.encryptString(JSON.stringify(value)).toString("base64") };
      this.save(record);
      attempt.created = record;
    }
    this.progress(record.costEstimate ? `Generating your answer · maximum ${require("../core/lib/koin-network/purchase-quote").credits(record.costEstimate.maxCharge)} credits · up to ${require("../core/lib/koin-network/purchase-quote").credits(record.maxPaid)} purchased credits ${input.paidFirst ? "before" : "after"} free credits` : "Generating your answer…");
    let prefix = "", sequence = 0, amount = 0n;
    const delivered = completion => {
      const answer = this.verify(completion, input, record.id, [...this.recoveryProviders(record), ...this.excludedProviders()]), next = answer.choices[0].message.content, receipt = answer.koin.receipt;
      if (!next.startsWith(prefix) || BigInt(receipt.usage.amount) < amount || (receipt.sequence !== undefined && receipt.sequence < sequence)) throw Error("Network stream prefix changed");
      const delta = next.slice(prefix.length); prefix = next; sequence = receipt.sequence ?? sequence; amount = BigInt(receipt.usage.amount);
      this.save({ ...record, state: "answered", answer: this.storage.encryptString(JSON.stringify(answer)).toString("base64") });
      if (delta && value.stream !== false) this.progress({ requestId: record.id, delta, servedModel: input.model, creditsAtoms: receipt.usage.amount });
      return answer;
    };
    try {
      // Older credit services reject unknown request fields. Advertise delegated
      // receipt support only after this exact service announces the protocol.
      if (isUsd(this.product) && this.providerDeviceProof === undefined) {
        try { await this.call("capabilities", {}, signal); }
        catch { signal.throwIfAborted(); this.providerDeviceProof = false; }
      }
      const providerDeviceProof = this.providerDeviceProof === true;
      // A provider can disappear while the price/capabilities request is in
      // flight. Check immediately before admission; saved completed replies
      // above remain recoverable independently of live provider availability.
      if (isUsd(this.product) && this.providerWallets) { await this.models(signal); this.available(input.model); }
      attempt.dispatched = true;
      // Buffering is a caller delivery preference, not a wire preference.
      // Stream signed network receipts even for complete-response callers so
      // long replies do not wait silently behind an HTTP gateway.
      const response = await this.call("chat", { ...(providerDeviceProof ? { providerDeviceProof: 1 } : {}), billing: "koin-" + this.product, requestId: record.id, model: input.model, messages: input.messages, max_tokens: input.maxOutput,
        stream: true, ...(record.maxPaid !== undefined ? { maxPaid: record.maxPaid } : {}), ...(input.freeOnly !== undefined ? { freeOnly: input.freeOnly } : {}), ...(input.paidFirst ? { paidFirst: true } : {}), ...(input.runId ? { runId: input.runId } : {}) }, signal, delivered);
      const answer = this.verify(response.completion, input, record.id, [...this.recoveryProviders(record), ...this.excludedProviders()]);
      // Persist the verified answer before displaying it. The service has already
      // recorded this one usage charge and retains an encrypted recovery copy.
      this.save({ ...record, state: "answered", answer: this.storage.encryptString(JSON.stringify(answer)).toString("base64") });
      requireComplete(answer, value);
      signal.throwIfAborted();
      await this.call("acknowledge", { requestId: record.id, receiptHash: answer.koin.receiptHash }, signal).catch(() => {});
      return answer;
    } catch (e) {
      if (e.code === "credit-response-interrupted" && attempt.dispatched && !signal.aborted) {
        const answer = await this.interruptedAnswer(record, input, signal, delivered);
        if (answer) return answer;
      }
      if (attempt.dispatched && this.read()?.state === "pending" && !signal.aborted) {
        await this.call("cancel", { requestId: record.id }, AbortSignal.any([signal, AbortSignal.timeout(10000)])).catch(() => {});
        // Preserve the request ID: the server may have committed an answer
        // before a lost response. Retry retrieves it without another debit.
      }
      throw e;
    }
  }
}
module.exports = { PrepaidChat };
