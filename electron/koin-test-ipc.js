"use strict";
const { isPrepaid, isUsd } = require("../core/lib/koin-network/product");
const fs = require("fs"), path = require("path");
const { trustedMainDocument } = require("./window-security");
const { configuration } = require("./koin-test-config");
const { KoinChain } = require("../core/lib/koin-network/chain");
const { FundingRecovery } = require("./koin-funding-recovery");
const { JournalSet } = require("../core/lib/koin-network/journal-set");
const { TestPayments } = require("./koin-test-payments");
const { TestAccess } = require("./koin-test-access");
const P = require("../core/lib/koin-network/job-protocol");
const crypto = require("crypto");
// Current USD credits use the same reviewed service on both release channels.
// Historical custody, funding and imported pilot controls remain Test-only.
const PUBLIC_CREDIT_ACTIONS = new Set([
  "wallet-info", "wallet-connect", "purchase-connect", "purchase-recover-connection", "purchase-info", "purchase-capabilities", "model-pricing",
  "purchase-estimate", "purchase-preview", "purchase-approve", "credit-purchase-retry", "purchase-stop",
  "chat-info", "credit-status", "chat-estimate", "chat-completion", "chat-recover", "chat-ack", "inference-request",
  "run-open", "run-chat", "run-list", "run-status", "run-stop", "stop",
  "provider-public-info", "provider-public-status", "provider-public-earnings", "provider-public-stop",
  "provider-public-start", "provider-public-download", "provider-public-model", "provider-public-models",
  "provider-public-authorize", "provider-public-revoke"
]);
const { FundedSessionClient } = require("./koin-session-client");
const { createSessionReview } = require("./koin-session-review");
const { ChatFlow } = require("./koin-chat-flow");
function readConfig(file) {
  if (fs.statSync(file).size > 16384) throw Error("Test manifest is too large");
  return configuration(JSON.parse(fs.readFileSync(file, "utf8")));
}
function save(file, value) {
  const temp = file + ".tmp", fd = fs.openSync(temp, "w", 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + "\n"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
}
function registerTestPaymentIPC({ ipcMain, dialog, core, getMainWindow, origin, dataDir, isTest, powerMonitor }) {
  const { PluginCreditAccess, creditBinding, workflow } = require("./plugin-credit-access");
  const creditAccess = new PluginCreditAccess({ dataDir });
  const nativeCreditCallers = new WeakMap();
  const prepaidRoot = path.join(dataDir, "koin-prepaid-v1"), usdRoot = path.join(dataDir, "koin-prepaid-usd-v1");
  const productRoot = d => isUsd(d) ? usdRoot : prepaidRoot;
  let root = fs.existsSync(path.join(usdRoot, "deployment.json")) ? usdRoot : fs.existsSync(path.join(prepaidRoot, "deployment.json")) ? prepaidRoot : path.join(dataDir, "koin-foundation-test");
  let configFile = path.join(root, "deployment.json"), journals = path.join(root, "journals");
  let journal, payments, sessionClient, sessionId, sessionRun, access, chatAbort, sessionAbort, worker, workerAbort, workerTrack, stopVersion = 0, busy = false, disposed = false;
  const pluginPaymentContext = new (require("node:async_hooks").AsyncLocalStorage)();
  const requestOwners = new Map();
  const creditService = new (require("./credit-service").CreditService)({ dataDir, account: core.creditAccount || core.account, dialog,
    storage: (core.creditAccount || core.account)?.safeStorage, service: require("../core/lib/koin-network/credit-service.json"),
    purchaseProgress: value => {
      const window = getMainWindow(), progress = require("./credit-purchase-progress").purchaseProgress(value);
      if (!disposed && progress && trustedMainDocument({ sender: window?.webContents, senderFrame: window?.webContents.mainFrame }, window, origin))
        window.webContents.send("koin:purchase-progress", progress);
    },
    progress: value => { const caller = pluginPaymentContext.getStore(), window = caller?.window || getMainWindow(), contents = caller?.webContents || window?.webContents; if (window && !window.isDestroyed() && contents && !contents.isDestroyed?.()) contents.send("koin:chat-progress", typeof value === "string" ? { text: value } : value); } });
  const pluginCreditServices = new Map();
  const pluginTasks = new Map(), removingPlugins = new Set();
  function pluginCreditService(pluginId, fingerprint) {
    if (removingPlugins.has(pluginId)) throw Error("Plugin is being removed");
    const scope = crypto.createHash("sha256").update(pluginId + "|" + fingerprint).digest("hex");
    if (!pluginCreditServices.has(scope)) pluginCreditServices.set(scope, new (require("./credit-service").CreditService)({
      dataDir: path.join(dataDir, "plugin-finance", scope), account: core.creditAccount || core.account,
      storage: (core.creditAccount || core.account)?.safeStorage, service: require("../core/lib/koin-network/credit-service.json"),
      deviceFreeAccount: creditService.deviceFree, dialog,
      progress: value => { const caller=pluginPaymentContext.getStore(), contents=caller?.webContents;
        if (!disposed && contents && !contents.isDestroyed?.()) contents.send("koin:chat-progress", typeof value === "string" ? {text:value}:value); }
    }));
    return pluginCreditServices.get(scope);
  }
  let creditBusy = false, purchaseSync = null;
  const creditProvider = new (require("./credit-provider").CreditProvider)({ service: creditService, core, dialog });
  const activeRequests = new Set(), paymentRequests = new Set();
  const open = () => {
    if (disposed) throw Error("Test payments are closing");
    if (!payments) {
      const config = readConfig(configFile), client = new KoinChain(config.deployment);
      journal = new FundingRecovery(journals, { mode: config.mode, client, maxRcPerDay: config.maxRcPerDay });
      access = new TestAccess({ file: path.join(root, "test-access.enc"), config, wallet: core.account.wallet, settings: core.account.settings, safeStorage: core.account.safeStorage });
      payments = new TestPayments({ config, client, journal, wallet: core.account.wallet, dialog, authorizeHost: () => access.claimHost(),
        purchaseQuote: async (amount, owner, signal) => (await flow(getMainWindow()).call("quote", { amount }, signal)).args });
    }
    return payments;
  };
  const sessionPair = async wanted => {
    const config = await open().session(wanted); await access.claimHost(); if (!config) return null;
    if (sessionId !== config.session) {
      sessionClient = new FundedSessionClient({ config, mainnetPilot: readConfig(configFile).mode === "mainnet-pilot", file: path.join(root, "session-" + config.session + ".json"),
        authorize: (pin, signal) => access.authorize(pin, signal),
        sign: hash => core.account.wallet.signHash(hash) });
      sessionId = config.session;
      sessionRun = createSessionReview({ client: sessionClient, dialog, testDeployment: true, mainnetPilot: readConfig(configFile).mode === "mainnet-pilot",
        track: controller => { sessionAbort = controller; const release = core.gateway.network.trackShadowRequest(controller); return () => { release(); sessionAbort = null; }; } });
    }
    return { config, client: sessionClient, run: sessionRun };
  };
  const getSession = async () => { const pair = await sessionPair(); if (!pair) throw Error("Reserve a Test session and wait for irreversible confirmation first"); return pair.run; };
  const flow = window => {
    const config = readConfig(configFile), prepaid = isPrepaid(config.deployment), contents = pluginPaymentContext.getStore()?.webContents || window.webContents;
    const Type = prepaid ? require("./koin-prepaid-chat").PrepaidChat : ChatFlow;
    return new Type({ file: path.join(root, prepaid ? "prepaid-chat-recovery.json" : "chat-recovery.json"), storage: core.account.safeStorage,
      payments: open(), session: sessionPair, config, access, providerWallets: () => [core.account.wallet?.address],
      progress: value => { if (!window.isDestroyed() && !contents.isDestroyed?.()) contents.send("koin:chat-progress", typeof value === "string" ? { text: value } : value); } });
  };
  const withChatSignal = async (window, run, payment = false, provider = false) => {
    const controller = new AbortController(); activeRequests.add(controller); if (payment) paymentRequests.add(controller); const stop = () => controller.abort();
    const caller = pluginPaymentContext.getStore(), contents = caller?.webContents || window.webContents;
    requestOwners.set(controller, contents);
    const stopEvents = caller && !payment && !provider ? ["closed"] : ["hide", "minimize", "closed"];
    const navigation = (_event, _url, _inPlace, mainFrame) => { if (mainFrame) stop(); };
    for (const event of stopEvents) window.on(event, stop);
    contents.on("did-start-navigation", navigation); contents.on("render-process-gone", stop); contents.on("destroyed", stop);
    const release = core.gateway.network.trackShadowRequest(controller);
    const callerSignal = caller?.signal;
    const signal = AbortSignal.any([controller.signal, ...(callerSignal ? [callerSignal] : []), AbortSignal.timeout(600000)]);
    try { return await run(signal); }
    catch (error) {
      if (signal.aborted && provider) throw Error("Provider setup stopped. Check Earn for the current sharing status.");
      if (signal.aborted && payment) throw Error("Payment review stopped. Any signed transaction remains saved; check confirmation before retrying.");
      if (signal.aborted && (creditService.service.state === "ready" || (fs.existsSync(configFile) && isPrepaid(readConfig(configFile).deployment)))) throw Error("Chat stopped. Unused credits become available automatically; any saved answer can be recovered.");
      if (signal.aborted) throw Error(signal.reason?.name === "TimeoutError"
        ? "The network request timed out. Your saved payment and any pending request are preserved. Send the same message again to continue"
        : "Network chat stopped. Your saved payment and any pending request are preserved. Keep the app open and send the same message again to continue");
      throw error;
    }
    finally { release(); for (const event of stopEvents) window.removeListener(event, stop);
      contents.removeListener("did-start-navigation", navigation); contents.removeListener("render-process-gone", stop); contents.removeListener("destroyed", stop); activeRequests.delete(controller); paymentRequests.delete(controller); requestOwners.delete(controller); }
  };
  const inFlight = new Set();
  const handlePayment = async (event, action, input) => {
    if (disposed) throw Error("Credit service is closing");
    const pluginCaller = pluginPaymentContext.getStore();
    if (pluginCaller?.creditLease && !creditAccess.valid(pluginCaller.creditLease)) throw Error("Credit access was revoked");
    const callerCreditService = pluginCaller ? pluginCreditService(pluginCaller.pluginId, pluginCaller.fingerprint) : creditService;
    const window = pluginCaller?.window || getMainWindow();
    const contents = pluginCaller?.webContents || window?.webContents;
    if (pluginCaller ? !window || window.isDestroyed() || !pluginCaller.backgroundNative && (!contents || contents.isDestroyed?.() || event.sender !== contents || event.senderFrame !== contents.mainFrame || event.senderFrame.url !== pluginCaller.entry) : !trustedMainDocument(event, window, origin)) throw Error("Desktop window access denied");
    if (action === "network-overview") {
      if (input !== undefined || disposed) throw Error("Network overview takes no arguments and requires an open app");
      // An activated credit network owns its model/qualification/receipt view.
      // Never replace a failed read of it with an unrelated public network.
      if (callerCreditService.service.state === "ready") return callerCreditService.run(action, input, AbortSignal.timeout(10000));
      if (!isTest) return { network: await core.gateway.network.overview(AbortSignal.timeout(10000)) };
      if ([usdRoot, prepaidRoot].includes(root) && fs.existsSync(configFile)) {
        const config = readConfig(configFile);
        if (isPrepaid(config.deployment)) { open(); access.authorize(config.schedulerUrl); return flow(window).network(); }
      }
      // Custody-only and fresh profiles can still inspect the public network
      // without opening a payment journal or waiting for credit activation.
      return { network: await core.gateway.network.overview(AbortSignal.timeout(10000)) };
    }
    if (!isTest && (!PUBLIC_CREDIT_ACTIONS.has(action) || callerCreditService.service.state !== "ready")) return { enabled: false, mode: "test-deployment" };
    if (typeof action !== "string" || Buffer.byteLength(JSON.stringify(input ?? null)) > (["chat-completion", "chat-estimate", "run-chat"].includes(action) ? 28000 : 16384)) throw Error("Invalid Test payment action");
    if (action === "wallet-info") {
      if (input !== undefined || disposed) throw Error("Wallet connection status takes no arguments and requires an open app");
      return callerCreditService.walletInfo(AbortSignal.timeout(10000));
    }
    if (action === "wallet-connect") {
      if (disposed || !window.isVisible() || window.isMinimized()) throw Error("Return to the visible app to connect your wallet");
      if (input !== undefined && (!input || Array.isArray(input) || Object.keys(input).some(k => k !== "sessionOnly") || typeof input.sessionOnly !== "boolean")) throw Error("Invalid wallet connection option");
      if (busy) throw Error("Finish or cancel the open wallet or payment review first");
      busy = true;
      try { return await withChatSignal(window, signal => callerCreditService.connectWallet(window, input || {}, signal), true); }
      finally { busy = false; }
    }
    if (action === "purchase-recover-connection" && pluginCaller) throw Error("Open Core to recover the original purchase connection");
    if (["purchase-connect", "purchase-recover-connection"].includes(action)) {
      if (input !== undefined || disposed) throw Error("Purchase connection takes no arguments and requires an open app");
      if (!window.isVisible() || window.isMinimized()) throw Error("Return to the visible app to buy credits");
      if (busy) throw Error("Finish or cancel the open wallet or payment review first");
      busy = true;
      try { return await withChatSignal(window, async signal => {
        const checking = purchaseSync; checking?.abort.abort();
        if (checking) await checking.promise;
        signal.throwIfAborted();
        if (action === "purchase-connect") return callerCreditService.preparePurchase(window, signal);
        const c = await callerCreditService.context(signal);
        return callerCreditService.purchases.recoverConnection(c, window, signal);
      }, true); }
      finally { busy = false; }
    }
    // Purchases use the public USD service, independently of any earlier
    // wallet deployment that still supports balance reads or recovery.
    if (action === "purchase-info") {
      if (input !== undefined || disposed) throw Error("Purchase availability takes no arguments and requires an open app");
      return callerCreditService.purchaseInfo(AbortSignal.timeout(10000));
    }
    if (action === "purchase-capabilities") {
      if (input !== undefined || disposed) throw Error("Purchase capabilities take no arguments and require an open app");
      return callerCreditService.purchaseCapabilities(AbortSignal.timeout(10000));
    }
    if (action === "model-pricing") {
      if (input !== undefined || disposed) throw Error("Model pricing takes no arguments and requires an open app");
      return require("./credit-model-pricing").modelPricing(callerCreditService, AbortSignal.timeout(10000));
    }
    if (action.startsWith("provider-public-")) {
      if (action === "provider-public-authorize") {
        if (disposed || !window.isVisible() || window.isMinimized()) throw Error("Return to the visible app to enable earning");
        if (input !== undefined && (!input || Array.isArray(input) || Object.keys(input).some(k => k !== "sessionOnly") || typeof input.sessionOnly !== "boolean")) throw Error("Invalid earning authorization option");
        return withChatSignal(window, signal => creditProvider.authorize(window, input || {}, signal), false, true);
      }
      if (action === "provider-public-revoke") {
        if (input !== undefined || disposed || !window.isVisible() || window.isMinimized()) throw Error("Return to the visible app to remove this device's earning authorization");
        return withChatSignal(window, signal => creditProvider.revoke(window, signal), false, true);
      }
      if (action === "provider-public-models") {
        if (disposed || !window.isVisible() || window.isMinimized()) throw Error("Return to the visible app to choose models to share");
        return withChatSignal(window, signal => creditProvider.selectModels(input, signal), false, true);
      }
      if (action === "provider-public-model") {
        if (disposed || !window.isVisible() || window.isMinimized()) throw Error("Return to the visible app to choose a provider model");
        return withChatSignal(window, signal => creditProvider.selectModel(input, signal), false, true);
      }
      if (input !== undefined || disposed) throw Error("Provider controls take no arguments");
      if (action === "provider-public-info") return creditProvider.info();
      if (action === "provider-public-status") return creditProvider.status();
      if (action === "provider-public-earnings") return creditProvider.earnings();
      if (action === "provider-public-stop") return creditProvider.stop();
      if (!["provider-public-start", "provider-public-download"].includes(action)) throw Error("Unknown provider action");
      if (!window.isVisible() || window.isMinimized()) throw Error("Return to the visible app to set up sharing");
      if (action === "provider-public-start") { workerAbort?.abort(); await worker?.stop(); workerTrack?.(); workerTrack = null; }
      return withChatSignal(window, signal => action === "provider-public-download" ? creditProvider.download(signal) : creditProvider.start(signal), false, true);
    }
    if (action === "purchase-stop") {
      if (input !== undefined || disposed) throw Error("Payment Stop takes no arguments and requires an open app");
      purchaseSync?.abort.abort(); callerCreditService.purchases.stop();
      for (const controller of paymentRequests) controller.abort();
      return { state: "stopped" };
    }
    if (action === "stop") { stopVersion++; purchaseSync?.abort.abort(); payments?.stop(); callerCreditService.purchases.stop(); for (const controller of activeRequests) controller.abort(); chatAbort?.abort(); sessionAbort?.abort(); if (workerAbort && !worker?.running) workerAbort.abort(); return { state: "stopped", enabled: true, mode: fs.existsSync(configFile) ? readConfig(configFile).mode : "test-deployment" }; }
    // Account activation is independent of historical wallet manifests. Do not
    // migrate, rewrite, or consume old custody balances to activate USD credits.
    if (callerCreditService.service.state === "ready") {
      if (["chat-estimate", "chat-completion", "chat-recover", "run-open", "run-chat", "inference-request"].includes(action) &&
          (core.gateway.network.status?.().privacyMode === "local-only" || core.settings?.get?.("network.privacyMode") === "local-only"))
        throw Error("Local-Only is on. Choose Network to use network credits.");
      if (action === "chat-info") return callerCreditService.info(AbortSignal.timeout(10000));
      if (["run-list", "run-status", "run-stop"].includes(action)) return callerCreditService.run(action, input, AbortSignal.timeout(10000));
      if (["credit-status", "chat-estimate"].includes(action)) return callerCreditService.run(action, input, AbortSignal.timeout(10000));
      if (["chat-completion", "chat-recover", "chat-ack", "run-open", "run-chat", "inference-request"].includes(action)) {
        if (disposed || creditBusy) throw Error("Finish or stop the current chat first");
        const continuation = pluginCaller && (["run-chat", "chat-ack"].includes(action) || action === "chat-completion" && creditAccess.valid(pluginCaller.creditLease));
        if (!continuation && (!window.isVisible() || window.isMinimized() || pluginCaller?.isVisible && !pluginCaller.isVisible())) throw Error("Return to this app to start a network chat or credit run");
        creditBusy = true;
        try { return await withChatSignal(window, signal => callerCreditService.run(action, input, signal, undefined, pluginCaller?.creditBinding)); }
        finally { creditBusy = false; }
      }
    }
    if (action === "worker-stop") {
      if (input !== undefined) throw Error("Provider controls take no arguments");
      workerAbort?.abort(); await worker?.stop(); workerTrack?.(); workerTrack = null; return { state: "test_worker_stopped" };
    }
    if (["purchase-estimate", "purchase-preview"].includes(action)) {
      if (disposed || !window.isVisible() || window.isMinimized()) throw Error("Return to the visible app for the current price");
      return withChatSignal(window, signal => callerCreditService.run(action, input, AbortSignal.any([signal, AbortSignal.timeout(action === "purchase-preview" ? 45000 : 15000)])), true);
    }
    if (["purchase-approve", "credit-purchase-retry"].includes(action)) {
      if (disposed || busy) throw Error("Finish or cancel the open payment approval first");
      if (!window.isVisible() || window.isMinimized()) throw Error("Return to the visible desktop window to review payment");
      busy = true;
      try { return await withChatSignal(window, async signal => {
        // Confirmation polling is read-only and must yield to a user action.
        // Track Stop/hide across this handoff, before opening any native review.
        const checking = purchaseSync; checking?.abort.abort();
        if (checking) await checking.promise;
        signal.throwIfAborted();
        return callerCreditService.run(action === "credit-purchase-retry" ? "purchase-retry" : action, input, signal, window);
      }, true); }
      finally { busy = false; }
    }
    if (action === "chat-info") {
      if (!fs.existsSync(configFile)) return callerCreditService.info();
      const config = readConfig(configFile);
      if (!isPrepaid(config.deployment)) return { ...await callerCreditService.info(), legacyRecoveryAvailable: true };
      open(); let blocked = "";
      try { access.authorize(config.schedulerUrl); } catch (e) { blocked = String(e.message).slice(0, 220); }
      const recovery = flow(window).read();
      return { product: config.deployment.product || "legacy-reservations", enabled: true, configured: true, model: config.model, mode: config.mode, maxOutput: config.maxOutput,
        ...(isPrepaid(config.deployment) ? { maxRequestCredits: require("../core/lib/koin-network/purchase-quote").credits(config.limits.perJob) } : {}), blocked,
        recoveryAvailable: !blocked && ["pending", "answered"].includes(recovery?.state) };
    }
    if (["chat-estimate", "credit-status"].includes(action)) {
      if (!fs.existsSync(configFile)) throw Error(callerCreditService.service.reason || "The credit service is not available yet");
      const config = readConfig(configFile);
      if (!isPrepaid(config.deployment)) throw Error("The earlier KOIN account is preserved for recovery. Credit service activation is pending.");
      open(); access.authorize(config.schedulerUrl);
      return action === "credit-status" ? flow(window).status() : flow(window).estimate(input, AbortSignal.timeout(10000));
    }
    if (action === "provider-status") {
      if (!fs.existsSync(configFile) || !worker?.running) return { state: "offline", label: "OFFLINE", detail: "Turn on to provide AI to the network." };
      const config = readConfig(configFile); access.authorize(config.schedulerUrl);
      if (worker.status().backoff) return { state: "paused", label: "PAUSED", detail: worker.status().backoffReason || "This computer is busy." };
      return require("./koin-provider-status").readProviderStatus({ config, access, signal: AbortSignal.timeout(10000) });
    }
    if (busy || disposed) throw Error("Finish the open Test payment action first");
    busy = true; const activeVersion = stopVersion;
    const active = () => activeVersion === stopVersion && !disposed && !window.isDestroyed() && window.isVisible() && !window.isMinimized();
    try {
      if (["purchase", "purchase-retry", "fund-rewards", "reserve", "refund", "revoke", "release", "resume", "correct-mana"].includes(action) && fs.existsSync(configFile))
        require("./credit-purchase-journals").guardOtherJournals(dataDir, journals, readConfig(configFile));
      if (action === "status" && !fs.existsSync(configFile)) return { enabled: true, configured: false, mode: "test-deployment" };
      if (action === "connect-prepaid") {
        if (purchaseSync) throw Error("Purchase confirmation is finishing. Try connecting again in a moment.");
        if (input !== undefined) throw Error("Choose the prepaid connection with the native picker");
        const picked = await dialog.showOpenDialog(window, { title: "Connect prepaid AI credits", filters: [{ name: "JSON", extensions: ["json"] }], properties: ["openFile"] });
        if (picked.canceled) return { state: "cancelled" };
        const next = readConfig(picked.filePaths[0]);
        if (!isPrepaid(next.deployment) || next.owner !== core.account.wallet.address) throw Error("Prepaid connection must match this wallet");
        const destination = productRoot(next.deployment);
        if (fs.existsSync(path.join(destination, "deployment.json"))) throw Error("This credit product is already connected; keep its existing records");
        const previous = fs.existsSync(configFile) ? readConfig(configFile) : null;
        if (previous && (previous.deployment.credits === next.deployment.credits || previous.deployment.rewards === next.deployment.rewards)) throw Error("Prepaid uses separate contracts; legacy balances must be preserved");
        if (previous) {
          open();
          for (const tx of journal.nonceCoordinator.list().filter(t => ["signing", "signed"].includes(t.state))) await journal.nonceCoordinator.reconcile(tx.id);
          if (journal.nonceCoordinator.list().some(t => ["signing", "signed"].includes(t.state))) throw Error("A previous wallet purchase is still being confirmed. Its records must finish reconciling before switching payment contracts.");
        }
        await new KoinChain(next.deployment).verify();
        const answer = await dialog.showMessageBox(window, { type: "question", title: "Connect prepaid credits", message: "Use the new Buy credits → Chat account?",
          detail: `Wallet: ${next.owner}\nService: ${next.schedulerUrl}\nCredits contract: ${next.deployment.credits}\n\nNew purchases buy nonrefundable credits. Your old KOIN balances and payment records stay in the original account. Connecting does not transfer them or approve any payment.`,
          buttons: ["Cancel", "Connect prepaid credits"], defaultId: 0, cancelId: 0, noLink: true });
        if (answer.response !== 1 || !active()) return { state: "cancelled" };
        workerAbort?.abort(); await worker?.stop(); workerTrack?.(); workerTrack = null; worker = null;
        payments?.stop(); journal?.close(); payments = journal = sessionClient = sessionRun = access = null; sessionId = null;
        fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
        save(path.join(destination, "deployment.json"), next);
        root = destination; configFile = path.join(root, "deployment.json"); journals = path.join(root, "journals");
        open(); return { enabled: true, configured: true, product: next.deployment.product, mode: next.mode, state: "prepaid_connected" };
      }
      if (action === "import") {
        if (input !== undefined) throw Error("Choose the manifest with the native file picker");
        if (fs.existsSync(configFile)) throw Error("This Test deployment is already pinned. Use Refresh to reload your existing account. Changing deployments requires reviewed migration");
        const picked = await dialog.showOpenDialog(window, { title: "Choose public Test deployment manifest", filters: [{ name: "JSON", extensions: ["json"] }], properties: ["openFile"] });
        if (picked.canceled) return { state: "cancelled" };
        const config = readConfig(picked.filePaths[0]), client = new KoinChain(config.deployment); await client.verify();
        if (core.account.wallet.address !== config.owner) throw Error("Manifest belongs to a different wallet");
        const review = await dialog.showMessageBox(window, { type: "question", title: "Configure payment testing", message: config.mode === "mainnet-pilot" ? "Use this MAINNET deployment with real KOIN?" : "Use this Foundation testnet deployment?",
          detail: `Test wallet: ${config.owner}\nBackend: ${config.schedulerUrl}\nCredits: ${config.deployment.credits}\nRewards: ${config.deployment.rewards}\nModel: ${config.model}\nChain: ${config.deployment.chainId}\n\n${config.mode === "mainnet-pilot" ? "MAINNET: payments and rewards use real KOIN. Each deposit and spending approval requires a native review." : "Foundation testnet: payments and rewards use test KOIN."} Your existing profile remains in use. No transaction is signed by importing this file.`,
          buttons: ["Cancel", config.mode === "mainnet-pilot" ? "Use mainnet pilot" : "Use Test deployment"], defaultId: 0, cancelId: 0, noLink: true });
        if (review.response !== 1 || !active()) return { state: "cancelled" };
        if (isPrepaid(config.deployment)) { root = productRoot(config.deployment); configFile = path.join(root, "deployment.json"); journals = path.join(root, "journals"); }
        fs.mkdirSync(root, { recursive: true, mode: 0o700 }); save(configFile, config);
        return { enabled: true, configured: true, mode: config.mode, mainnetPaymentsEnabled: config.mode === "mainnet-pilot" };
      }
      if (action === "restore") {
        if (input !== undefined) throw Error("Choose the backup with the native folder picker");
        const picked = await dialog.showOpenDialog(window, { title: "Choose Test journal backup", properties: ["openDirectory"] });
        if (picked.canceled) return { state: "cancelled" };
        const guard = new JournalSet(journals, { maintenance: true });
        try {
          const backup = guard.inspect(picked.filePaths[0]); if (!backup.restorable) throw Error("This backup predates newer activity and cannot safely replace the journals");
          const review = await dialog.showMessageBox(window, { type: "warning", title: "Restore Test journals", message: "Restore this current journal backup?",
            detail: `Backup: ${backup.id}\nCreated: ${new Date(backup.createdAt).toISOString()}\nPending transactions and approvals stay pending. Restore never unlocks or resubmits a payment.`,
            buttons: ["Cancel", "Restore journals"], defaultId: 0, cancelId: 0, noLink: true });
          if (review.response !== 1 || !active()) return { state: "cancelled" };
          payments?.stop(); journal?.close(); journal = null; payments = null;
          return { state: "restored", ...guard.restore(picked.filePaths[0]) };
        } finally { guard.close(); }
      }
      const controller = open();
      if (["chat-completion", "chat-ack", "chat-recover"].includes(action)) {
        const config = readConfig(configFile); access.authorize(config.schedulerUrl);
        if (!active()) throw Error("Return to the visible desktop window to chat");
        if (action === "chat-ack") { flow(window).acknowledge(input); return { state: "delivered" }; }
        if (action === "chat-recover") {
          if (input !== undefined) throw Error("Recovery uses the saved request");
          return await withChatSignal(window, signal => flow(window).recover(window, signal));
        }
        // Previous diagnostic requests must be resolved before the normal
        // composer can start a different request against this account.
        for (const name of (isPrepaid(config.deployment) ? [] : fs.readdirSync(root)).filter(n => /^request-[a-f0-9]{64}\.json$/.test(n) || n === "last-request.json")) {
          const old = JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
          if (old.state !== "pending") continue;
          const pair = await sessionPair(P.digest(old.session));
          if (!pair) throw Error("An earlier diagnostic request needs recovery in your network account");
          const result = await pair.client.requestStatus(P.digest(old.id), AbortSignal.timeout(10000));
          if (!["cancelled", "settled"].includes(result.state)) throw Error("An earlier diagnostic request is still pending. Check it under Advanced & recovery before starting a new chat");
          save(path.join(root, name), { ...old, state: result.state });
        }
        return await withChatSignal(window, signal => flow(window).chat(window, input, signal));
      }
      if (action === "worker-start" || action === "worker-stop") {
        if (input !== undefined) throw Error("Test worker controls take no arguments");
        if (action === "worker-stop") { workerAbort?.abort(); await worker?.stop(); workerTrack?.(); workerTrack = null; return { state: "test_worker_stopped" }; }
        if (worker?.running) return { state: "test_worker_running" };
        const config = readConfig(configFile); access.authorize(config.schedulerUrl); await access.claimHost();
        const answer = await dialog.showMessageBox(window, { type: "question", title: "Run Test inference worker", message: "Serve requests for this Test backend?",
          detail: `Backend: ${config.schedulerUrl}\nModel: ${config.model}\nWallet: ${config.owner}\n\nUses your installed models and hardware. Pauses the older earning worker on this computer so only this connection uses its AI capacity. ${config.mode === "mainnet-pilot" ? "MAINNET: funded jobs and rewards use real KOIN." : "Foundation testnet: jobs and rewards use test KOIN."} Rewards are automatic; no payout signature is requested.`,
          buttons: ["Cancel", "Start Test worker"], defaultId: 0, cancelId: 0, noLink: true });
        if (answer.response !== 1 || !active()) return { state: "cancelled" };
        access.authorize(config.schedulerUrl);
        if (core.gateway.earn?.stop) await core.gateway.earn.stop({ userIntent: true });
        const { Worker } = require("../core/lib/worker");
        worker = new Worker({ schedulerUrl: config.schedulerUrl, wallet: core.account.wallet, runtime: core.runtime, hardware: core.hardware,
          models: core.models, koinFundedRehearsalJobs: config.mode === "test-deployment", koinShadowJobs: false, fundedOnly: true,
          koinMainnetPilotJobs: config.mode === "mainnet-pilot", koinMainnetTarget: { chainId: config.deployment.chainId, credits: config.deployment.credits, creditsHash: config.deployment.creditsHash,
            policyHash: config.policyHash, domain: require("../core/lib/koin-network/payment-mode").testDomain(config.deployment, config.schedulerUrl) } });
        workerAbort = new AbortController(); workerTrack = core.gateway.network.trackShadowRequest(workerAbort);
        workerAbort.signal.addEventListener("abort", () => worker.stop().catch(() => {}), { once: true });
        try {
          const hold = await core.runtime.acquireFor(config.model, { signal: workerAbort.signal }); hold.release(); workerAbort.signal.throwIfAborted();
          if (!active()) throw Error("Provider startup cancelled; return to the app and turn it on again");
          await worker.start(); workerAbort.signal.throwIfAborted(); return { state: "test_worker_running" };
        }
        catch (e) { await worker.stop(); workerTrack?.(); workerTrack = null; throw e; }
      }
      if (action === "access") {
        if (input !== undefined) throw Error("Choose Test access with the native file picker");
        const picked = await dialog.showOpenDialog(window, { title: "Choose private Test access file", filters: [{ name: "JSON", extensions: ["json"] }], properties: ["openFile"] });
        if (picked.canceled) return { state: "cancelled" };
        if (fs.statSync(picked.filePaths[0]).size > 16384) throw Error("Test access file too large");
        return access.install(JSON.parse(fs.readFileSync(picked.filePaths[0], "utf8")));
      }
      if (["chat", "chat-retry", "chat-status"].includes(action)) {
        if (action !== "chat-status" && (typeof input !== "string" || !input.trim() || Buffer.byteLength(input) > 12000)) throw Error("Enter a Test prompt up to 12 KB");
        await getSession();
        const config = await controller.session(), file = path.join(root, "request-" + config.session + ".json");
        // Preserve old pending requests across an explicitly approved new session.
        const legacy = path.join(root, "last-request.json");
        if (!fs.existsSync(file) && fs.existsSync(legacy)) { const old = JSON.parse(fs.readFileSync(legacy, "utf8")); if (old.session === config.session) save(file, old); }
        if (action === "chat-status") {
          const pending = JSON.parse(fs.readFileSync(file, "utf8"));
          if (pending.session !== config.session) throw Error("Pending request belongs to another Test session");
          const result = await sessionClient.requestStatus(pending.id, AbortSignal.timeout(10000));
          if (["cancelled", "settled"].includes(result.state)) save(file, { ...pending, state: result.state });
          return { ...result, state: "request_" + result.state };
        }
        const requestHash = P.hash(input);
        let pending;
        if (action === "chat-retry") {
          pending = JSON.parse(fs.readFileSync(file, "utf8"));
          if (pending.session !== config.session || pending.requestHash !== requestHash) throw Error("Retry requires the original session and exact prompt");
          P.digest(pending.id);
        } else {
          if (fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).state === "pending") throw Error("Recover the pending request before starting another");
          pending = { id: crypto.randomBytes(32).toString("hex"), session: config.session, requestHash, state: "pending" }; save(file, pending);
        }
        chatAbort = new AbortController(); const stop = () => chatAbort?.abort();
        for (const event of ["hide", "minimize", "closed"]) window.on(event, stop);
        const tracked = core.gateway.network.trackShadowRequest(chatAbort);
        try {
          const answer = await sessionClient.consume({ schedulerUrl: config.schedulerUrl, messages: [{ role: "user", content: input }],
            model: config.model, maxOutput: config.maxOutput, requestId: pending.id, signal: AbortSignal.any([chatAbort.signal, AbortSignal.timeout(180000)]) });
          save(file, { ...pending, state: "complete" });
          return { state: "answered", requestId: pending.id, answer: answer.choices?.[0]?.message?.content || "", usage: answer.usage, koin: answer.koin };
        } finally { tracked(); for (const event of ["hide", "minimize", "closed"]) window.removeListener(event, stop); chatAbort = null; }
      }
      if (action === "backup") {
        if (input !== undefined) throw Error("Choose the backup location with the native folder picker");
        const picked = await dialog.showOpenDialog(window, { title: "Choose Test backup destination", properties: ["openDirectory", "createDirectory"] });
        if (picked.canceled) return { state: "cancelled" };
        const guard = new JournalSet(journals, { maintenance: true });
        try { const m = guard.snapshot(path.join(picked.filePaths[0], "koin-test-backup-" + Date.now())); return { state: "backed_up", id: m.id }; }
        finally { guard.close(); }
      }
      if (action === "payouts") {
        const config = readConfig(configFile), auth = access.authorize(config.schedulerUrl);
        const response = await fetch(config.schedulerUrl + "/koin/test/status", { redirect: "error", signal: AbortSignal.timeout(10000), headers: { authorization: "Bearer " + auth.sessionToken } });
        const chunks = []; let size = 0; for await (const part of response.body) { size += part.length; if (size > 65536) throw Error("Test payout response too large"); chunks.push(part); }
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!response.ok || value.mode !== config.mode || value.mainnetPaymentsEnabled !== (config.mode === "mainnet-pilot") || !Array.isArray(value.payouts)) throw Error("Test payout status unavailable");
        return { enabled: true, ...value, state: "payout_status" };
      }
      if (action === "status") {
        let accessReady = false;
        try { access.authorize(readConfig(configFile).schedulerUrl); accessReady = true; } catch { /* Missing invitation, locked storage or offline mode. */ }
        const cfg = readConfig(configFile);
        if (isPrepaid(cfg.deployment) && accessReady) {
          const credit = await flow(window).status();
          return { enabled: true, configured: true, accessReady, product: cfg.deployment.product, owner: cfg.owner, mode: cfg.mode,
            mainnetPaymentsEnabled: cfg.mode === "mainnet-pilot", worker: worker?.status() || null, session: null,
            credits: credit.balance, creditState: credit.credits, purchases: credit.purchases, usage: credit.usage, purchasePending: !!controller.pendingPurchase() };
        }
        const status = await controller.status();
        return { worker: worker?.status() || null, configured: true, accessReady, ...status, session: await controller.session() };
      }
      if (["session-review", "session-status", "session-retry", "session-revoke"].includes(action)) return (await getSession())(window, action.slice(8));
      if (!["purchase", "purchase-retry", "fund-rewards", "reserve", "refund", "revoke", "release", "check", "resume", "recover", "repair", "correct-mana"].includes(action)) throw Error("Unknown Test payment action");
      if (["purchase", "purchase-retry"].includes(action)) return await withChatSignal(window, async signal => {
        const result = await controller.run(window, action, input, signal); signal.throwIfAborted();
        if (result.state === "cancelled") return result;
        if (isPrepaid(readConfig(configFile).deployment)) {
          if (result.deposit?.txId) await flow(window).call("purchase", { txId: result.deposit.txId }, signal).catch(() => {});
          return { ...result, product: readConfig(configFile).deployment.product, state: result.status === "cancelled" ? "cancelled" : !result.deposit ? "purchase_unavailable" : "purchase_pending" };
        }
        return await flow(window).confirm(window, result, signal);
      });
      return await controller.run(window, action, input);
    } finally { busy = false; }
  };
  ipcMain.handle("koin:test-payments", (event, action, input) => {
    const pending = handlePayment(event, action, input);
    inFlight.add(pending);
    return pending.finally(() => inFlight.delete(pending));
  });
  const purchaseTimer = setInterval(() => {
    if (disposed || busy || purchaseSync) return;
    const publicReady = creditService.service.state === "ready", legacyReady = payments && isPrepaid(readConfig(configFile).deployment);
    if (!publicReady && !legacyReady) return;
    const window = getMainWindow(); if (!window || window.isDestroyed()) return;
    const pending = purchaseSync = { abort: new AbortController(), promise: null };
    const abort = pending.abort, untrack = core.gateway.network.trackShadowRequest(abort);
    pending.promise = (async () => { try {
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]);
      if (legacyReady) {
        try {
          access.authorize(readConfig(configFile).schedulerUrl, signal);
          await payments.syncPurchases((txId, nextSignal) => flow(window).call("purchase", { txId }, nextSignal), signal);
        } catch { /* Expired older access must not prevent public-account confirmation. */ }
      }
      if (publicReady) await creditService.run("purchase-sync", undefined, signal);
    } catch { /* Existing credits and chat remain independent of RPC recovery. */ }
    finally { untrack(); if (purchaseSync === pending) purchaseSync = null; }
    })();
  }, 10000); purchaseTimer.unref();
  let providerTick = false, providerPending = null, disposal = null;
  const providerTimer = setInterval(async () => {
    if (disposed || providerTick || creditService.service.state !== "ready") return;
    providerTick = true; providerPending = creditProvider.tick();
    try { await providerPending; } finally { providerTick = false; providerPending = null; }
  }, 15000); providerTimer.unref();
  let providerWake = null;
  const wakeProvider = () => {
    if (disposed || providerWake) return;
    providerWake = Promise.resolve().then(() => {
      if (!disposed) return creditProvider.wake();
    }).catch(() => { /* Periodic recovery retries if the network is still unavailable. */ }).finally(() => { providerWake = null; });
  };
  powerMonitor?.on("resume", wakeProvider);
  function validatePluginCaller({ pluginId, fingerprint, entry: expectedEntry, window, webContents = window?.webContents, signal, nativeCreditCaller } = {}, action) {
    const entry = window && !window.isDestroyed() && webContents && !webContents.isDestroyed?.() ? webContents.mainFrame.url : "";
    const native = nativeCreditCallers.get(nativeCreditCaller);
    const background = !webContents && native && !native.signal.aborted && native.pluginId === pluginId && native.fingerprint === fingerprint && native.entry === expectedEntry && ["credit-status", "chat-info", "chat-estimate", "chat-completion", "chat-ack"].includes(action);
    const allowed = new Set(["inference-request", "credit-status", "chat-info", "chat-estimate", "chat-completion", "chat-ack", "chat-recover", "stop", "run-open", "run-chat", "run-list", "run-status", "run-stop"]);
    if (disposed || !window || window.isDestroyed() || !require("../core/lib/plugins/package").safeId(pluginId) || !/^[a-f0-9]{64}$/.test(fingerprint || "") || !expectedEntry?.startsWith(`kai-plugin://${pluginId}/`) || !background && entry !== expectedEntry || !allowed.has(action)) throw Error("Plugin payment action denied");
    signal?.throwIfAborted();
    return background ? { sender: null, senderFrame: null, backgroundNative: true } : { sender: webContents, senderFrame: webContents.mainFrame };
  }
  const adapter = {
    async removePluginData(pluginId, fingerprint) {
      if (!require("../core/lib/plugins/package").safeId(pluginId) || !/^[a-f0-9]{64}$/.test(fingerprint || "")) throw Error("Invalid plugin identity");
      removingPlugins.add(pluginId);
      try {
        creditAccess.removePlugin(pluginId);
        // The host has already aborted the plugin lifetime. Wait for its
        // last journal writes, including requests that were awaiting consent.
        await Promise.allSettled([...(pluginTasks.get(pluginId) || [])]);
        const scope = crypto.createHash("sha256").update(pluginId + "|" + fingerprint).digest("hex");
        await pluginCreditServices.get(scope)?.dispose();
        pluginCreditServices.delete(scope);
        await require("../core/lib/plugins/remove-directory").removeOwnedDirectory(path.join(dataDir, "plugin-finance"), scope);
      } finally { removingPlugins.delete(pluginId); }
    },
    registerNativeCreditCaller(record) {
      record.controller.signal.throwIfAborted();
      const token = Object.freeze({});
      nativeCreditCallers.set(token, { pluginId: record.manifest.id, fingerprint: record.fingerprint, entry: `kai-plugin://${record.manifest.id}/${record.manifest.entry}`, signal: record.controller.signal });
      return token;
    },
    listCreditAccess: () => creditAccess.list(),
    revokeCreditAccess: id => creditAccess.revoke(id),
    endCreditScope: (owner, runId) => creditAccess.end(owner, runId),
    async accessForPlugin(scope, caller) {
      workflow(scope); validatePluginCaller(caller, "chat-completion");
      const context = await pluginCreditService(caller.pluginId, caller.fingerprint).context(caller.signal);
      validatePluginCaller(caller, "chat-completion");
      return creditAccess.status({ ...caller, accountBinding: creditBinding(context) }, scope);
    },
    async completeForPlugin(input, scope, caller, review) {
      workflow(scope); validatePluginCaller(caller, "chat-completion");
      if (!input || !Array.isArray(input.messages) || typeof input.model !== "string" || Buffer.byteLength(JSON.stringify(input)) > 28000) throw Error("Invalid network credit request");
      const request = structuredClone(input);
      const context = await pluginCreditService(caller.pluginId, caller.fingerprint).context(caller.signal);
      const binding = creditBinding(context);
      // The estimate is authenticated by the same account used for approval.
      if (core.gateway.network.status?.().privacyMode === "local-only" || core.settings?.get?.("network.privacyMode") === "local-only") throw Error("Local-Only is on. Choose Network to use network credits.");
      const raw = await context.flow.estimate(request, caller.signal), estimate = raw?.estimate || raw;
      if (estimate?.unit !== "USD-1e-8" || estimate.model !== request.model.replace(/^koinos-network:/, "") ||
          ![estimate.maxCharge, estimate.maxFree, estimate.maxPaid].every(n => typeof n === "string" && /^(0|[1-9]\d{0,19})$/.test(n)) || BigInt(estimate.maxFree) + BigInt(estimate.maxPaid) !== BigInt(estimate.maxCharge)) throw Error("The network credit estimate could not be verified");
      if (estimate.allowed !== true) throw Error("Not enough eligible credits for this network request");
      validatePluginCaller(caller, "chat-completion");
      const lease = await creditAccess.acquire({ ...caller, accountBinding: binding }, scope, () => review(estimate), caller.signal);
      try { return await adapter.runForPlugin("chat-completion", request, { ...caller, signal: lease.signal }, { lease, binding }); }
      finally { lease.release(); }
    },
    // Public native SDK adapter: identical credit authority for any granted
    // publisher, with the actual installed renderer bound by the caller.
    runForPlugin(action, input, { pluginId, fingerprint, entry: expectedEntry, window, webContents = window?.webContents, isVisible, signal, nativeCreditCaller } = {}, authorization) {
      let event;
      try { event = validatePluginCaller({ pluginId, fingerprint, entry: expectedEntry, window, webContents, signal, nativeCreditCaller }, action); }
      catch (error) { return Promise.reject(error); }
      if (authorization && (action !== "chat-completion" || !creditAccess.valid(authorization.lease))) return Promise.reject(Error("Credit access was revoked"));
      if (action === "stop") {
        for (const [controller, owner] of requestOwners) if (owner === webContents) controller.abort();
        return Promise.resolve({ state: "stopped" });
      }
      const pending = pluginPaymentContext.run({ pluginId, fingerprint, window, webContents, isVisible, signal, entry: expectedEntry, backgroundNative: event.backgroundNative, creditLease: authorization?.lease, creditBinding: authorization?.binding }, () => handlePayment(event, action, input));
      inFlight.add(pending);
      return pending.finally(() => inFlight.delete(pending));
    },
    // Wallet transfers and credit purchases share one signer. Acquire the same
    // review gate before either can sign or select a nonce; background payment
    // reconciliation also yields until the explicit transfer has settled.
    withWalletSpend(run) {
      if (disposed) return Promise.reject(Error("Credit service is closing"));
      if (busy || purchaseSync) return Promise.reject(Error("Finish the current payment review or confirmation check before sending from your wallet."));
      if (typeof run !== "function") return Promise.reject(Error("A wallet transfer is required"));
      busy = true;
      const pending = Promise.resolve().then(run);
      inFlight.add(pending);
      return pending.finally(() => { busy = false; inFlight.delete(pending); });
    },
    isProviding: () => !!worker?.running || !!creditProvider.worker?.running, dispose() {
    if (disposal) return disposal;
    disposed = true; creditAccess.dispose(); clearInterval(purchaseTimer); clearInterval(providerTimer); powerMonitor?.removeListener("resume", wakeProvider);
    purchaseSync?.abort.abort(); for (const service of pluginCreditServices.values()) service.dispose(); pluginCreditServices.clear(); creditService.dispose(); payments?.stop(); creditService.purchases.stop();
    for (const controller of activeRequests) controller.abort();
    chatAbort?.abort(); sessionAbort?.abort(); workerAbort?.abort(); workerTrack?.();
    // Keep the shared-profile lock until signed-byte staging, polling and
    // workers have settled. Another app must never open a half-written journal.
    disposal = Promise.allSettled([...inFlight, purchaseSync?.promise, providerPending, providerWake, creditProvider.dispose(), worker?.stop()]).then(() => {});
    return disposal;
  } };
  for (const [method, callerIndex] of [["runForPlugin", 2], ["completeForPlugin", 2], ["accessForPlugin", 1]]) {
    const invoke = adapter[method];
    adapter[method] = function (...args) {
      const id = args[callerIndex]?.pluginId;
      if (removingPlugins.has(id)) return Promise.reject(Error("Plugin is being removed"));
      const tasks = pluginTasks.get(id) || new Set(); pluginTasks.set(id, tasks);
      const task = Promise.resolve().then(() => invoke.apply(adapter, args));
      tasks.add(task);
      return task.finally(() => { tasks.delete(task); if (!tasks.size && pluginTasks.get(id) === tasks) pluginTasks.delete(id); });
    };
  }
  return adapter;
}
module.exports = { registerTestPaymentIPC, readConfig };
