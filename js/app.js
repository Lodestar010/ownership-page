/*
 * Ownership — one-page app logic.
 *
 * Reads are done with a plain JSON-RPC provider against the public Arc testnet
 * RPC (no wallet needed). Writes (registration) are built from the real
 * Registrar ABI and sent through the visitor's own wallet — this page never
 * holds keys and never signs anything itself.
 *
 * Contract facts (verified against @lodestarfo/arc-naming-contracts v0.2.2
 * ABIs and contracts/Registrar.sol):
 *   - Registrar.available(label) -> bool
 *   - Registrar.quoteFor(label, account) -> (tierPrice, bulkSurcharge)
 *       total = tierPrice + bulkSurcharge — the quote IS the whole price.
 *       The surcharge already rides inside quoteFor's second figure;
 *       adding bulkPriceOf on top counts it twice (fixed 2026-12-30).
 *       Prices come from the contract's tier table, read live via quoteFor.
 *       1-2 char names are locked.
 *   - Registrar.register(label, newOwner) payable — single step, no
 *     commit/reveal; overpayment is refunded by the contract.
 *   - Names hang off ROOT_NODE = bytes32(0):
 *       node = keccak256(abi.encodePacked(ROOT_NODE, keccak256(label)))
 *   - Registry.owner(node) -> current owner (zero address = unregistered)
 *   - Registry.resolver(node) -> the resolver set for the name (zero = none)
 *   - Registry.setResolver(node, resolver) — owner only; points the name at
 *     the deployment's Resolver (CFG.RESOLVER_ADDRESS).
 *   - Resolver.contenthash(node) -> the name's content hash (empty = unset)
 *   - Resolver.setContenthash(node, bytes) — owner only.
 *   - Registrar.expiryOf(node) -> term expiry (terms are 2 years, renewals free)
 *   - Payment is the chain's native token (USDC on Arc, 18 decimals here).
 */
(function () {
  "use strict";
  var CFG = window.OWNERSHIP_CONFIG;

  var REGISTRY_ABI = [
    "function owner(bytes32 node) view returns (address)",
    "function resolver(bytes32 node) view returns (address)",
    "function setResolver(bytes32 node, address resolver)",
    "function isApprovedForAll(address owner, address operator) view returns (bool)",
    "function setApprovalForAll(address operator, bool approved)",
    "function setOwner(bytes32 node, address newOwner)"
  ];
  var MARKETPLACE_ABI = [
    "function listingFor(string label) view returns (address seller, uint256 price, bool active)",
    "function feeBpsFor(bytes32 node) view returns (uint256)",
    "function list(string label, uint256 price)",
    "function cancelListing(string label)",
    "function buy(string label) payable"
  ];
  var RESOLVER_ABI = [
    "function contenthash(bytes32 node) view returns (bytes)",
    "function setContenthash(bytes32 node, bytes hash)"
  ];
  var REGISTRAR_ABI = [
    "function available(string label) view returns (bool)",
    "function quoteFor(string label, address account) view returns (uint256 tierPrice, uint256 bulkSurcharge)",
    "function expiryOf(bytes32 node) view returns (uint64)",
    "function lifecycleState(bytes32 node) view returns (uint8)",
    "function release(string label)",
    "function register(string label, address newOwner) payable",
    "function registerSubname(bytes32 parentNode, string label, address newOwner) payable",
    "function revokeSubname(bytes32 parentNode, string label)",
    "function subnamePrice(bytes32 parentNode) view returns (uint256)",
    "function subnamePermanent(bytes32 parentNode) view returns (bool)",
    "function syncTransfer(bytes32 node)",
    "function lastUseOf(bytes32 node) view returns (uint64)",
    "function isFamilyFree(address account) view returns (bool)",
    "event SubnameRegistered(bytes32 indexed subnode, bytes32 indexed parentNode, string label, address indexed owner, uint64 expiry)",
    "event SubnameRevoked(bytes32 indexed subnode, bytes32 indexed parentNode)"
  ];

  var readProvider = new ethers.JsonRpcProvider(CFG.RPC_URL);
  var registry = new ethers.Contract(CFG.REGISTRY_ADDRESS, REGISTRY_ABI, readProvider);
  var registrar = new ethers.Contract(CFG.REGISTRAR_ADDRESS, REGISTRAR_ABI, readProvider);
  var resolver = new ethers.Contract(CFG.RESOLVER_ADDRESS, RESOLVER_ABI, readProvider);
  var marketplace = new ethers.Contract(CFG.MARKETPLACE_ADDRESS, MARKETPLACE_ABI, readProvider);

  // Wallet state: { kind: 'metamask' | 'walletconnect', provider (BrowserProvider),
  //                 signer, address }
  var wallet = null;
  // Last lookup: { label, available, node, owner }
  var lastLookup = null;

  var $ = function (id) { return document.getElementById(id); };
  var connectBtn = $("connect-btn"), connectPanel = $("connect-panel"), connectNote = $("connect-note");
  var lookupForm = $("lookup-form"), labelInput = $("label-input"), lookupBtn = $("lookup-btn");
  var resultBox = $("lookup-result"), registerPanel = $("register-panel");
  var registerPrice = $("register-price"), registerBtn = $("register-btn"), registerStatus = $("register-status");
  var pointPanel = $("point-panel"), pointResolver = $("point-resolver"), pointContenthash = $("point-contenthash");
  var setResolverBtn = $("set-resolver-btn"), contenthashInput = $("contenthash-input");
  var setContenthashBtn = $("set-contenthash-btn"), pointStatus = $("point-status");
  var subnamesPanel = $("subnames-panel"), subnamesIntro = $("subnames-intro"), subnamesList = $("subnames-list");
  var subnamesManage = $("subnames-manage"), subnameLabelInput = $("subname-label-input");
  var subnameParentSuffix = $("subname-parent-suffix"), subnameOwnerInput = $("subname-owner-input");
  var subnamePriceEl = $("subname-price"), createSubnameBtn = $("create-subname-btn"), subnameStatus = $("subname-status");
  var transferPanel = $("transfer-panel"), transferIntro = $("transfer-intro"), transferOwnerEl = $("transfer-owner");
  var transferManage = $("transfer-manage"), transferToInput = $("transfer-to-input");
  var transferBtn = $("transfer-btn"), transferStatus = $("transfer-status");
  var marketPanel = $("market-panel"), marketIntro = $("market-intro"), marketListed = $("market-listed");
  var marketPriceEl = $("market-price"), marketSellerEl = $("market-seller"), marketFeeLine = $("market-fee-line");
  var marketListForm = $("market-list-form"), marketPriceInput = $("market-price-input");
  var marketApproveBtn = $("market-approve-btn"), marketListBtn = $("market-list-btn");
  var marketBuyBtn = $("market-buy-btn"), marketCancelBtn = $("market-cancel-btn"), marketStatus = $("market-status");
  var releasePanel = $("release-panel"), releaseBtn = $("release-btn"), releaseStatus = $("release-status");
  var operatorSection = $("operator-section"), operatorInput = $("operator-input");
  var operatorCurrent = $("operator-current"), operatorStatus = $("operator-status");
  var approveOperatorBtn = $("approve-operator-btn"), removeOperatorBtn = $("remove-operator-btn");

  function shortAddr(a) { return a.slice(0, 6) + "…" + a.slice(-4); }
  function fmtUsdc(wei) {
    var s = ethers.formatEther(wei);
    if (s.indexOf(".") >= 0) s = s.replace(/0+$/, "").replace(/\.$/, ".0");
    return s + " USDC";
  }
  function nodeForLabel(label) {
    var labelHash = ethers.keccak256(ethers.toUtf8Bytes(label));
    // ROOT_NODE is bytes32(0) in both Registry and Registrar (see contracts/*.sol).
    return ethers.keccak256(ethers.concat([ethers.ZeroHash, labelHash]));
  }
  function errText(e) {
    if (!e) return "unknown error";
    if (e.code === 4001 || (e.info && e.info.error && e.info.error.code === 4001)) return "You rejected the request in your wallet.";
    if (e.shortMessage) return e.shortMessage;
    if (e.reason) return e.reason;
    return e.message || String(e);
  }
  function contractErrText(e) {
    var m = errText(e);
    if (m.indexOf("NameLocked") >= 0) return "That name is locked (1–2 character names can't be registered).";
    if (m.indexOf("AlreadyRegistered") >= 0) return "That name was just registered by someone else.";
    if (m.indexOf("InsufficientPayment") >= 0) return "The price changed before the transaction went through — look the name up again for a fresh quote.";
    if (m.indexOf("LabelTooLong") >= 0) return "That name is too long.";
    if (m.indexOf("Unauthorized") >= 0) return "Only the name's owner can change this — connect the wallet that owns the name.";
    if (m.indexOf("ParentNotActive") >= 0) return "The parent name isn't active, so it can't take subnames right now.";
    if (m.indexOf("SubnamePermanent") >= 0) return "Subnames under this name are permanent — they can't be revoked.";
    if (m.indexOf("NotRegistered") >= 0) return "That subname doesn't exist under this name.";
    if (m.indexOf("LabelEmpty") >= 0) return "Enter a subname first.";
    if (m.indexOf("CALL_EXCEPTION") >= 0) return "The contract rejected the transaction. Look the name up again and retry.";
    return m;
  }

  /* ---------------- Wallet connection ---------------- */

  function wcConfigured() {
    return CFG.REOWN_PROJECT_ID && CFG.REOWN_PROJECT_ID !== "REPLACE_ME" &&
      window.OwnershipWC && typeof window.OwnershipWC.init === "function";
  }
  if (wcConfigured()) {
    try {
      window.OwnershipWC.init(CFG.REOWN_PROJECT_ID, {
        chainId: CFG.CHAIN_ID, chainName: CFG.CHAIN_NAME,
        rpcUrl: CFG.RPC_URL, explorerUrl: CFG.EXPLORER_URL
      });
    } catch (e) { /* WalletConnect stays off; MetaMask path unaffected. */ }
  }

  function refreshConnectButton() {
    if (wallet) {
      connectBtn.textContent = shortAddr(wallet.address) + " — Disconnect";
      connectPanel.classList.add("hidden");
    } else {
      connectBtn.textContent = "Connect Wallet";
    }
  }

  async function ensureArcNetwork(eip1193) {
    var chainIdHex = await eip1193.request({ method: "eth_chainId" });
    if (parseInt(chainIdHex, 16) === CFG.CHAIN_ID) return;
    try {
      await eip1193.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: "0x" + CFG.CHAIN_ID.toString(16) }]
      });
    } catch (switchErr) {
      // 4902 = chain not added yet: offer to add Arc Testnet, then switch.
      if (switchErr && (switchErr.code === 4902 || (switchErr.data && switchErr.data.originalError && switchErr.data.originalError.code === 4902))) {
        await eip1193.request({
          method: "wallet_addEthereumChain",
          params: [{
            chainId: "0x" + CFG.CHAIN_ID.toString(16),
            chainName: CFG.CHAIN_NAME,
            nativeCurrency: { name: "USD Coin", symbol: "USDC", decimals: 18 },
            rpcUrls: [CFG.RPC_URL],
            blockExplorerUrls: [CFG.EXPLORER_URL]
          }]
        });
      } else {
        throw switchErr;
      }
    }
  }

  async function adoptProvider(eip1193, kind) {
    await ensureArcNetwork(eip1193);
    var provider = new ethers.BrowserProvider(eip1193);
    var signer = await provider.getSigner();
    var address = await signer.getAddress();
    // Re-check the network after any switch/add.
    var net = await provider.getNetwork();
    if (Number(net.chainId) !== CFG.CHAIN_ID) {
      throw new Error("Your wallet is not on Arc Testnet yet. Switch networks and try again.");
    }
    wallet = { kind: kind, eip1193: eip1193, provider: provider, signer: signer, address: address };
    refreshConnectButton();
    if (lastLookup && lastLookup.available) showRegisterPanel(lastLookup.label);
    maybeShowPointPanel();
    maybeShowSubnamesPanel();
    maybeShowTransferPanel();
    maybeShowMarketPanel();
    maybeShowReleasePanel();
    if (eip1193 && typeof eip1193.on === "function") {
      eip1193.on("accountsChanged", function () { disconnectWallet(); });
      eip1193.on("chainChanged", function () { window.location.reload(); });
    }
  }

  var NO_WALLET_MSG = "No browser wallet found. On a phone, use the WalletConnect option, or open this page inside the MetaMask app's browser.";

  function looksLikeNoProvider(e) {
    var m = errText(e);
    return m.indexOf("getProvider") >= 0 ||
      (m.indexOf("request") >= 0 && m.indexOf("undefined") >= 0) ||
      m.indexOf("is not a function") >= 0;
  }

  async function connectInjected() {
    connectNote.textContent = "";
    var eth = window.ethereum;
    if (!eth || typeof eth.request !== "function") {
      connectNote.textContent = NO_WALLET_MSG;
      return;
    }
    try {
      // Probe before use: a stub or broken provider throws here, and the
      // plain message shows instead of a raw error from the wallet machinery.
      await eth.request({ method: "eth_chainId" });
    } catch (e) {
      connectNote.textContent = NO_WALLET_MSG;
      return;
    }
    try {
      await eth.request({ method: "eth_requestAccounts" });
      await adoptProvider(eth, "metamask");
    } catch (e) {
      if (e && e.code === 4001) {
        connectNote.textContent = "The connection request was declined in the wallet.";
      } else if (looksLikeNoProvider(e)) {
        connectNote.textContent = NO_WALLET_MSG;
      } else {
        connectNote.textContent = errText(e);
      }
    }
  }

  async function connectWalletConnect() {
    connectNote.textContent = "";
    if (!wcConfigured()) {
      connectNote.textContent = "WalletConnect isn't switched on for this copy of the page yet (no Reown project ID configured). The MetaMask option works now.";
      return;
    }
    try {
      var eip1193 = await window.OwnershipWC.connect();
      await adoptProvider(eip1193, "walletconnect");
    } catch (e) {
      connectNote.textContent = errText(e);
    }
  }

  async function disconnectWallet() {
    if (wallet && wallet.kind === "walletconnect" && window.OwnershipWC) {
      try { await window.OwnershipWC.disconnect(); } catch (e) { /* already gone */ }
    }
    wallet = null;
    refreshConnectButton();
    registerStatus.textContent = "";
    hidePoint();
    maybeShowSubnamesPanel();
    maybeShowTransferPanel();
    maybeShowMarketPanel();
    maybeShowReleasePanel();
    if (lastLookup && lastLookup.available) showRegisterPanel(lastLookup.label);
  }

  connectBtn.addEventListener("click", function () {
    if (wallet) { disconnectWallet(); return; }
    connectPanel.classList.toggle("hidden");
  });
  $("connect-metamask").addEventListener("click", connectInjected);
  $("connect-walletconnect").addEventListener("click", connectWalletConnect);

  /* ---------------- Lookup + register ---------------- */

  function normalizeLabel(raw) {
    var label = (raw || "").trim().toLowerCase();
    if (label.slice(-4) === ".arc") label = label.slice(0, -4);
    return label;
  }

  async function quote(label, account) {
    var q = await registrar.quoteFor(label, account);
    var total = q[0] + q[1];
    return { tierPrice: q[0], bulk: q[1], total: total };
  }

  function hideRegister() { registerPanel.classList.add("hidden"); }

  async function showRegisterPanel(label) {
    var account = wallet ? wallet.address : ethers.ZeroAddress;
    var q;
    try {
      q = await quote(label, account);
    } catch (e) {
      hideRegister();
      return;
    }
    var parts = [];
    if (q.total === 0n) {
      registerPrice.innerHTML = "<strong>Price: 0 testnet USDC</strong> for this name" + (wallet ? "" : " (connect a wallet to register)") + ".";
    } else {
      parts.push("name price " + fmtUsdc(q.tierPrice));
      if (q.bulk > 0n) parts.push("bulk surcharge " + fmtUsdc(q.bulk));
      registerPrice.innerHTML = "<strong>Price: " + fmtUsdc(q.total) + "</strong> (" + parts.join(" + ") + "), testnet USDC — one all-in price, paid once.";
    }
    registerPanel.classList.remove("hidden");
    registerBtn.disabled = !wallet;
    registerStatus.textContent = wallet ? "" : "Connect your wallet (top right) to register this name.";
  }

  async function doLookup(ev) {
    ev.preventDefault();
    var label = normalizeLabel(labelInput.value);
    hideRegister();
    hidePoint();
    hideSubnames();
    hideTransfer();
    registerStatus.textContent = "";
    resultBox.classList.remove("hidden");
    if (label.length < 3) {
      resultBox.innerHTML = "<p class='err'>Names are at least 3 characters — 1–2 character names are locked.</p>";
      lastLookup = null;
      return;
    }
    if (label.length > 64) {
      resultBox.innerHTML = "<p class='err'>That name is too long.</p>";
      lastLookup = null;
      return;
    }
    lookupBtn.disabled = true;
    resultBox.innerHTML = "<p>Checking <strong>" + label + ".arc</strong> on Arc testnet…</p>";
    try {
      var node = nodeForLabel(label);
      var isAvailable = await registrar.available(label);
      if (isAvailable) {
        lastLookup = { label: label, available: true, node: node };
        resultBox.innerHTML = "<p class='status-available'>✓ " + label + ".arc is available.</p>";
        showRegisterPanel(label);
      } else {
        var owner = await registry.owner(node);
        var expiry = await registrar.expiryOf(node);
        lastLookup = { label: label, available: false, node: node, owner: owner };
        var when = expiry > 0n
          ? new Date(Number(expiry) * 1000).toISOString().slice(0, 10)
          : "unknown";
        resultBox.innerHTML =
          "<p class='status-taken'>✗ " + label + ".arc is taken.</p>" +
          "<p>Owner: <span class='mono'>" + owner + "</span><br>Term ends (UTC): " + when + " — while a name stays in use, it renews at no charge.</p>";
        maybeShowPointPanel();
        maybeShowSubnamesPanel();
        maybeShowTransferPanel();
    maybeShowMarketPanel();
    maybeShowReleasePanel();
      }
    } catch (e) {
      lastLookup = null;
      resultBox.innerHTML = "<p class='err'>Lookup failed: " + contractErrText(e) + "</p>";
    } finally {
      lookupBtn.disabled = false;
    }
  }
  lookupForm.addEventListener("submit", doLookup);

  registerBtn.addEventListener("click", async function () {
    if (!wallet || !lastLookup || !lastLookup.available) return;
    var label = lastLookup.label;
    registerBtn.disabled = true;
    registerStatus.textContent = "Re-checking availability and price…";
    try {
      // Fresh reads right before building the transaction: the name may have
      // been taken, or the account-priced quote may have changed.
      var still = await registrar.available(label);
      if (!still) throw new Error("That name was just taken. Look it up again.");
      var q = await quote(label, wallet.address);
      var registrarSigned = new ethers.Contract(CFG.REGISTRAR_ADDRESS, REGISTRAR_ABI, wallet.signer);
      registerStatus.textContent = "Your wallet will ask you to confirm registering " + label + ".arc for " + fmtUsdc(q.total) + " (testnet).";
      var tx = await registrarSigned.register(label, wallet.address, { value: q.total });
      registerStatus.innerHTML = "Transaction sent — waiting for confirmation… <span class='mono'>" + tx.hash + "</span>";
      var receipt = await tx.wait();
      registerStatus.innerHTML =
        "✓ <strong>" + label + ".arc is yours.</strong> Registered to <span class='mono'>" + wallet.address +
        "</span> on Arc testnet. Tx: <a href='" + CFG.EXPLORER_URL + "/tx/" + receipt.hash + "'>" + receipt.hash + "</a>";
      // Refresh the lookup panel to the new reality.
      lastLookup.available = false;
      lastLookup.owner = wallet.address;
      hideRegister();
      maybeShowPointPanel();
      maybeShowSubnamesPanel();
      maybeShowTransferPanel();
    maybeShowMarketPanel();
    maybeShowReleasePanel();
      resultBox.innerHTML = "<p class='status-taken'>✗ " + label + ".arc is taken — by you. Welcome aboard.</p>";
    } catch (e) {
      registerStatus.textContent = "Registration failed: " + contractErrText(e);
    } finally {
      registerBtn.disabled = false;
    }
  });

  /* ---------------- Point this name (owner only) ---------------- */

  function hidePoint() { pointPanel.classList.add("hidden"); }

  // The panel belongs to the lookup flow: it shows only when the last
  // looked-up name has an owner and the connected wallet is that owner.
  function maybeShowPointPanel() {
    if (!wallet || !lastLookup || lastLookup.available || !lastLookup.owner) { hidePoint(); return; }
    if (lastLookup.owner === ethers.ZeroAddress) { hidePoint(); return; }
    if (lastLookup.owner.toLowerCase() !== wallet.address.toLowerCase()) { hidePoint(); return; }
    showPointPanel(lastLookup.node);
  }

  async function refreshPointPanel(node) {
    var current = await registry.resolver(node);
    var hash = await resolver.contenthash(node);
    if (current === ethers.ZeroAddress) {
      pointResolver.textContent = "not set";
    } else {
      pointResolver.textContent = current;
    }
    pointContenthash.textContent = (hash && hash !== "0x") ? hash : "not set";
    var already = current.toLowerCase() === CFG.RESOLVER_ADDRESS.toLowerCase();
    setResolverBtn.disabled = already;
    setResolverBtn.textContent = already ? "Set the resolver — already set" : "Set the resolver";
    return current;
  }

  async function showPointPanel(node) {
    pointStatus.textContent = "";
    pointResolver.textContent = "…";
    pointContenthash.textContent = "…";
    pointPanel.classList.remove("hidden");
    try {
      await refreshPointPanel(node);
    } catch (e) {
      pointStatus.textContent = "Could not read this name's current settings: " + contractErrText(e);
    }
  }

  function validContentHash(v) {
    // 0x-prefixed, even-length hex (whole bytes), at least one byte.
    return /^0x(?:[0-9a-fA-F]{2})+$/.test(v);
  }
  contenthashInput.addEventListener("input", function () {
    setContenthashBtn.disabled = !validContentHash(contenthashInput.value.trim());
  });

  setResolverBtn.addEventListener("click", async function () {
    if (!wallet || !lastLookup || lastLookup.available) return;
    var node = lastLookup.node;
    setResolverBtn.disabled = true;
    pointStatus.textContent = "Your wallet will ask you to confirm setting the resolver for " + lastLookup.label + ".arc.";
    try {
      var registrySigned = new ethers.Contract(CFG.REGISTRY_ADDRESS, REGISTRY_ABI, wallet.signer);
      var tx = await registrySigned.setResolver(node, CFG.RESOLVER_ADDRESS);
      pointStatus.innerHTML = "Transaction sent — waiting for confirmation… <span class='mono'>" + tx.hash + "</span>";
      var receipt = await tx.wait();
      await refreshPointPanel(node);
      pointStatus.innerHTML =
        "✓ <strong>Resolver set</strong> for " + lastLookup.label + ".arc. Tx: <a href='" + CFG.EXPLORER_URL + "/tx/" + receipt.hash + "'>" + receipt.hash + "</a>";
    } catch (e) {
      pointStatus.textContent = "Setting the resolver failed: " + contractErrText(e);
      try { await refreshPointPanel(node); } catch (e2) { /* keep the failure message */ }
    }
  });

  /* ---------------- Subnames ----------------
   * The contracts draw the line, and the panel follows it exactly:
   * creating and revoking subnames belongs to the parent name's owner, or to
   * an operator that owner approved for all (Registry.setApprovalForAll) —
   * which is the standing an agent's wallet acts under. The panel checks
   * both on the contracts and serves the two identically. Listing is a
   * public read: anyone can see a name's subnames.
   */

  function subnodeFor(parentNode, label) {
    var labelHash = ethers.keccak256(ethers.toUtf8Bytes(label));
    return ethers.keccak256(ethers.concat([parentNode, labelHash]));
  }

  function hideSubnames() {
    subnamesPanel.classList.add("hidden");
    subnamesManage.classList.add("hidden");
  }

  // Who the connected wallet is for this name, by the contracts' own rules.
  async function subnameStanding(node, owner) {
    if (!wallet) return { isOwner: false, isOperator: false };
    if (owner.toLowerCase() === wallet.address.toLowerCase()) return { isOwner: true, isOperator: false };
    var ok = await registry.isApprovedForAll(owner, wallet.address);
    return { isOwner: false, isOperator: !!ok };
  }

  async function loadSubnames(node, parentOwner) {
    // Subname creations are events on the Registrar. The chain's RPC caps
    // log scans, so the list is read from the explorer's index of the
    // Registrar's logs (newest first), filtered to this parent — then each
    // subname's current owner and term are read from the contracts (a
    // revoked subname has its term cleared, so it drops off on its own).
    var topic0 = ethers.id("SubnameRegistered(bytes32,bytes32,string,address,uint64)");
    var coder = new ethers.AbiCoder();
    var bySubnode = {};
    var order = [];
    var url = CFG.EXPLORER_URL + "/api/v2/addresses/" + CFG.REGISTRAR_ADDRESS + "/logs";
    for (var page = 0; page < 20 && url; page++) {
      var resp = await fetch(url);
      if (!resp.ok) throw new Error("The explorer could not list this name's subnames.");
      var data = await resp.json();
      var items = data.items || [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (!it.topics || it.topics[0] !== topic0) continue;
        if (!it.topics[2] || it.topics[2].toLowerCase() !== ethers.zeroPadValue(node, 32).toLowerCase()) continue;
        var sn = it.topics[1];
        if (bySubnode[sn]) continue; // newest first: the first sighting is the latest registration
        var decoded = coder.decode(["string", "uint64"], it.data);
        bySubnode[sn] = { subnode: sn, label: decoded[0] };
        order.push(sn);
      }
      if (data.next_page_params) {
        var qs = Object.keys(data.next_page_params).map(function (k) {
          return k + "=" + encodeURIComponent(data.next_page_params[k]);
        }).join("&");
        url = CFG.EXPLORER_URL + "/api/v2/addresses/" + CFG.REGISTRAR_ADDRESS + "/logs?" + qs;
      } else {
        url = null;
      }
    }
    var active = [];
    for (var j = 0; j < order.length; j++) {
      var item = bySubnode[order[j]];
      var subOwner = await registry.owner(item.subnode);
      var subExpiry = await registrar.expiryOf(item.subnode);
      if (subOwner !== ethers.ZeroAddress && subExpiry > 0n) {
        item.owner = subOwner;
        item.expiry = subExpiry;
        active.push(item);
      }
    }
    return active;
  }

  function renderSubnames(list, parentLabel, canManage, permanent) {
    subnamesList.textContent = "";
    if (list.length === 0) {
      var none = document.createElement("p");
      none.textContent = "No subnames yet under " + parentLabel + ".arc.";
      subnamesList.appendChild(none);
      return;
    }
    list.forEach(function (item) {
      var row = document.createElement("div");
      row.className = "subname-row";
      var who = document.createElement("span");
      who.className = "who";
      var strong = document.createElement("strong");
      strong.textContent = item.label + "." + parentLabel + ".arc";
      who.appendChild(strong);
      who.appendChild(document.createTextNode(" — owner "));
      var mono = document.createElement("span");
      mono.className = "mono";
      mono.textContent = item.owner;
      who.appendChild(mono);
      var when = new Date(Number(item.expiry) * 1000).toISOString().slice(0, 10);
      who.appendChild(document.createTextNode(" · term ends (UTC) " + when));
      row.appendChild(who);
      if (canManage && !permanent) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "secondary";
        btn.textContent = "Revoke";
        btn.addEventListener("click", function () { revokeSubname(item.label, btn); });
        row.appendChild(btn);
      }
      subnamesList.appendChild(row);
    });
    if (canManage && permanent) {
      var note = document.createElement("p");
      note.className = "muted";
      note.textContent = "Subnames under this name are permanent — they can't be revoked.";
      subnamesList.appendChild(note);
    }
  }

  async function refreshSubnames() {
    if (!lastLookup || lastLookup.available || !lastLookup.owner) { hideSubnames(); return; }
    var node = lastLookup.node, parentLabel = lastLookup.label, parentOwner = lastLookup.owner;
    subnamesPanel.classList.remove("hidden");
    subnamesList.textContent = "Reading subnames…";
    try {
      var standing = await subnameStanding(node, parentOwner);
      var canManage = standing.isOwner || standing.isOperator;
      var permanent = await registrar.subnamePermanent(node);
      var price = await registrar.subnamePrice(node);
      var list = await loadSubnames(node, parentOwner);
      renderSubnames(list, parentLabel, canManage, permanent);
      if (!wallet) {
        subnamesIntro.textContent = "Subnames under " + parentLabel + ".arc. Connect the wallet that owns this name — or an operator wallet it approved — to create or revoke subnames.";
        subnamesManage.classList.add("hidden");
        return;
      }
      if (!canManage) {
        subnamesIntro.textContent = "Subnames under " + parentLabel + ".arc. Your connected wallet doesn't own this name and isn't an approved operator for it, so this list is read-only here.";
        subnamesManage.classList.add("hidden");
        return;
      }
      subnamesIntro.textContent = standing.isOwner
        ? "You own " + parentLabel + ".arc — its subnames are yours to create and revoke."
        : "You're acting for " + parentLabel + ".arc as an approved operator — the standing an agent wallet acts under — with the same subname powers the owner has.";
      subnameParentSuffix.textContent = "." + parentLabel + ".arc";
      if (!subnameOwnerInput.value) subnameOwnerInput.value = wallet.address;
      subnamePriceEl.textContent = price > 0n
        ? "Price: " + fmtUsdc(price) + " (testnet), paid to the name's owner with the transaction."
        : "Free — this name's owner charges nothing for subnames.";
      operatorSection.classList.toggle("hidden", !standing.isOwner);
      subnamesManage.classList.remove("hidden");
    } catch (e) {
      subnamesList.textContent = "Could not read this name's subnames: " + contractErrText(e);
    }
  }

  function maybeShowSubnamesPanel() { refreshSubnames(); }

  createSubnameBtn.addEventListener("click", async function () {
    if (!wallet || !lastLookup || lastLookup.available) return;
    var node = lastLookup.node;
    var label = normalizeLabel(subnameLabelInput.value);
    var newOwner = subnameOwnerInput.value.trim();
    if (!label) { subnameStatus.textContent = "Enter a subname first."; return; }
    if (ethers.toUtf8Bytes(label).length > 63) { subnameStatus.textContent = "That subname is too long."; return; }
    if (!ethers.isAddress(newOwner)) { subnameStatus.textContent = "The owner address isn't a valid address."; return; }
    createSubnameBtn.disabled = true;
    try {
      var price = await registrar.subnamePrice(node);
      var registrarSigned = new ethers.Contract(CFG.REGISTRAR_ADDRESS, REGISTRAR_ABI, wallet.signer);
      subnameStatus.textContent = "Your wallet will ask you to confirm creating " + label + "." + lastLookup.label + ".arc.";
      var tx = await registrarSigned.registerSubname(node, label, newOwner, { value: price });
      subnameStatus.innerHTML = "Transaction sent — waiting for confirmation… <span class='mono'>" + tx.hash + "</span>";
      var receipt = await tx.wait();
      subnameStatus.innerHTML =
        "✓ <strong>" + label + "." + lastLookup.label + ".arc created</strong>, owned by <span class='mono'>" + newOwner +
        "</span>. Tx: <a href='" + CFG.EXPLORER_URL + "/tx/" + receipt.hash + "'>" + receipt.hash + "</a>";
      subnameLabelInput.value = "";
      await refreshSubnames();
    } catch (e) {
      subnameStatus.textContent = "Creating the subname failed: " + contractErrText(e);
    } finally {
      createSubnameBtn.disabled = false;
    }
  });

  async function revokeSubname(label, btn) {
    if (!wallet || !lastLookup || lastLookup.available) return;
    var node = lastLookup.node;
    btn.disabled = true;
    try {
      var registrarSigned = new ethers.Contract(CFG.REGISTRAR_ADDRESS, REGISTRAR_ABI, wallet.signer);
      subnameStatus.textContent = "Your wallet will ask you to confirm revoking " + label + "." + lastLookup.label + ".arc.";
      var tx = await registrarSigned.revokeSubname(node, label);
      subnameStatus.innerHTML = "Transaction sent — waiting for confirmation… <span class='mono'>" + tx.hash + "</span>";
      var receipt = await tx.wait();
      subnameStatus.innerHTML =
        "✓ <strong>" + label + "." + lastLookup.label + ".arc revoked</strong> — it is back with the parent name's owner. Tx: <a href='" +
        CFG.EXPLORER_URL + "/tx/" + receipt.hash + "'>" + receipt.hash + "</a>";
      await refreshSubnames();
    } catch (e) {
      subnameStatus.textContent = "Revoking failed: " + contractErrText(e);
      btn.disabled = false;
    }
  }

  async function refreshOperatorCurrent() {
    var addr = operatorInput.value.trim();
    if (!wallet || !ethers.isAddress(addr)) { operatorCurrent.textContent = ""; return; }
    try {
      var ok = await registry.isApprovedForAll(wallet.address, addr);
      operatorCurrent.textContent = ok
        ? "This address is currently an approved operator for your names."
        : "This address is not currently an approved operator for your names.";
    } catch (e) { operatorCurrent.textContent = ""; }
  }
  operatorInput.addEventListener("input", refreshOperatorCurrent);

  async function setOperator(approved) {
    if (!wallet) return;
    var addr = operatorInput.value.trim();
    if (!ethers.isAddress(addr)) { operatorStatus.textContent = "Enter a valid operator address first."; return; }
    approveOperatorBtn.disabled = true;
    removeOperatorBtn.disabled = true;
    try {
      var registrySigned = new ethers.Contract(CFG.REGISTRY_ADDRESS, REGISTRY_ABI, wallet.signer);
      operatorStatus.textContent = "Your wallet will ask you to confirm " + (approved ? "approving" : "removing") + " this operator.";
      var tx = await registrySigned.setApprovalForAll(addr, approved);
      operatorStatus.innerHTML = "Transaction sent — waiting for confirmation… <span class='mono'>" + tx.hash + "</span>";
      var receipt = await tx.wait();
      operatorStatus.innerHTML =
        "✓ Operator " + (approved ? "approved" : "approval removed") + " for <span class='mono'>" + addr + "</span>. Tx: <a href='" +
        CFG.EXPLORER_URL + "/tx/" + receipt.hash + "'>" + receipt.hash + "</a>";
      await refreshOperatorCurrent();
      await refreshSubnames();
    } catch (e) {
      operatorStatus.textContent = "That failed: " + contractErrText(e);
    } finally {
      approveOperatorBtn.disabled = false;
      removeOperatorBtn.disabled = false;
    }
  }
  approveOperatorBtn.addEventListener("click", function () { setOperator(true); });
  removeOperatorBtn.addEventListener("click", function () { setOperator(false); });

  setContenthashBtn.addEventListener("click", async function () {
    if (!wallet || !lastLookup || lastLookup.available) return;
    var node = lastLookup.node;
    var value = contenthashInput.value.trim();
    if (!validContentHash(value)) return;
    setContenthashBtn.disabled = true;
    pointStatus.textContent = "Your wallet will ask you to confirm setting the content hash for " + lastLookup.label + ".arc.";
    try {
      var resolverSigned = new ethers.Contract(CFG.RESOLVER_ADDRESS, RESOLVER_ABI, wallet.signer);
      var tx = await resolverSigned.setContenthash(node, value);
      pointStatus.innerHTML = "Transaction sent — waiting for confirmation… <span class='mono'>" + tx.hash + "</span>";
      var receipt = await tx.wait();
      await refreshPointPanel(node);
      pointStatus.innerHTML =
        "✓ <strong>Content hash set</strong> for " + lastLookup.label + ".arc. Tx: <a href='" + CFG.EXPLORER_URL + "/tx/" + receipt.hash + "'>" + receipt.hash + "</a>";
    } catch (e) {
      pointStatus.textContent = "Setting the content hash failed: " + contractErrText(e);
    } finally {
      setContenthashBtn.disabled = !validContentHash(contenthashInput.value.trim());
    }
  });

  /* ---------------- Transfer this name ----------------
   * Registry.setOwner moves the name; the contracts let the owner — or an
   * operator the owner approved for all, the standing an agent's wallet
   * acts under — make the transfer. A Registry transfer carries no hook,
   * so the page follows it with the Registrar's permissionless
   * syncTransfer: that records the move as a use of the name, the same
   * reset a sale gets immediately. Two wallet confirmations, both
   * explained before the first one is asked for.
   */

  function hideTransfer() {
    transferPanel.classList.add("hidden");
    transferManage.classList.add("hidden");
  }

  async function refreshTransfer() {
    if (!lastLookup || lastLookup.available || !lastLookup.owner) { hideTransfer(); return; }
    if (lastLookup.owner === ethers.ZeroAddress) { hideTransfer(); return; }
    var owner = lastLookup.owner;
    transferPanel.classList.remove("hidden");
    transferOwnerEl.textContent = owner;
    if (!wallet) {
      transferIntro.textContent = "Connect the wallet that owns this name — or an operator wallet it approved — to transfer it.";
      transferManage.classList.add("hidden");
      return;
    }
    var standing = await subnameStanding(lastLookup.node, owner);
    if (!standing.isOwner && !standing.isOperator) {
      transferIntro.textContent = "Your connected wallet doesn't own this name and isn't an approved operator for it, so it can't transfer it.";
      transferManage.classList.add("hidden");
      return;
    }
    transferIntro.textContent = standing.isOwner
      ? "You own " + lastLookup.label + ".arc — you can transfer it to another wallet."
      : "You're acting for " + lastLookup.label + ".arc as an approved operator — the standing an agent wallet acts under — and can transfer it for its owner.";
    transferManage.classList.remove("hidden");
  }

  function maybeShowTransferPanel() { refreshTransfer(); }

  transferBtn.addEventListener("click", async function () {
    if (!wallet || !lastLookup || lastLookup.available) return;
    var node = lastLookup.node;
    var label = lastLookup.label;
    var to = transferToInput.value.trim();
    if (!ethers.isAddress(to)) { transferStatus.textContent = "Enter a valid address for the new owner."; return; }
    if (to.toLowerCase() === lastLookup.owner.toLowerCase()) {
      transferStatus.textContent = "That address already owns this name.";
      return;
    }
    transferBtn.disabled = true;
    try {
      var registrySigned = new ethers.Contract(CFG.REGISTRY_ADDRESS, REGISTRY_ABI, wallet.signer);
      var registrarSigned = new ethers.Contract(CFG.REGISTRAR_ADDRESS, REGISTRAR_ABI, wallet.signer);
      transferStatus.textContent = "Your wallet will ask you to confirm transferring " + label + ".arc — first of two confirmations.";
      var tx = await registrySigned.setOwner(node, to);
      transferStatus.innerHTML = "Transfer sent — waiting for confirmation… <span class='mono'>" + tx.hash + "</span>";
      var receipt = await tx.wait();
      transferStatus.textContent = "Transfer confirmed. Your wallet will ask once more — the sync that records the move as a use of the name.";
      var tx2 = await registrarSigned.syncTransfer(node);
      await tx2.wait();
      transferStatus.innerHTML =
        "✓ <strong>" + label + ".arc transferred</strong> to <span class='mono'>" + to + "</span>. Tx: <a href='" +
        CFG.EXPLORER_URL + "/tx/" + receipt.hash + "'>" + receipt.hash + "</a>";
      transferToInput.value = "";
      // Re-run the lookup so every panel shows the new reality.
      labelInput.value = label;
      doLookup({ preventDefault: function () {} });
    } catch (e) {
      transferStatus.textContent = "The transfer failed: " + contractErrText(e);
    } finally {
      transferBtn.disabled = false;
    }
  });
  /* ---------------- Marketplace ----------------
   * The Marketplace contract holds the listing book. Listing asks the
   * seller to have approved the marketplace as a Registry operator
   * first (one-time) — the panel checks that standing and offers the
   * approval before the listing when it's missing. A buy is atomic:
   * the commons fee (a percentage that falls the longer the seller
   * held the name, waived for family sellers) goes to the Splitter,
   * the rest goes to the seller, ownership moves to the buyer, and
   * any overpayment comes straight back — all in the buy's own
   * transaction.
   */

  function hideMarket() {
    marketPanel.classList.add("hidden");
    marketListed.classList.add("hidden");
    marketListForm.classList.add("hidden");
  }

  function fmtAmount(wei) {
    var s = ethers.formatEther(wei);
    if (s.indexOf(".") >= 0) s = s.replace(/0+$/, "").replace(/\.$/, ".0");
    return s;
  }

  async function refreshMarket() {
    if (!lastLookup || lastLookup.available || !lastLookup.owner) { hideMarket(); return; }
    if (lastLookup.owner === ethers.ZeroAddress) { hideMarket(); return; }
    var label = lastLookup.label, node = lastLookup.node, owner = lastLookup.owner;
    marketPanel.classList.remove("hidden");
    marketStatus.textContent = "";
    var listing;
    try {
      listing = await marketplace.listingFor(label);
    } catch (e) { hideMarket(); return; }
    var isListed = listing[2];
    var standing = wallet ? await subnameStanding(node, owner) : { isOwner: false, isOperator: false };

    if (isListed) {
      var seller = listing[0], price = listing[1];
      marketListed.classList.remove("hidden");
      marketListForm.classList.add("hidden");
      marketPriceEl.textContent = fmtAmount(price);
      marketSellerEl.textContent = seller;
      var fee = 0n, feeBps = 0n, familyFree = false;
      try {
        familyFree = await registrar.isFamilyFree(seller);
        if (!familyFree) {
          feeBps = await marketplace.feeBpsFor(node);
          fee = (price * feeBps) / 10000n;
        }
      } catch (e) { /* fee line stays plain if the read fails */ }
      marketFeeLine.textContent = familyFree
        ? "This seller is family — no marketplace fee. The whole price goes to the seller."
        : "A sale at this price sends " + fmtAmount(fee) + " to the Splitter as the marketplace fee (" +
          (Number(feeBps) / 100).toString() + "% — the fee falls the longer a name is held) and " +
          fmtAmount(price - fee) + " to the seller, in the sale's own transaction.";
      var mine = wallet && wallet.address.toLowerCase() === seller.toLowerCase();
      marketBuyBtn.classList.toggle("hidden", !wallet || mine);
      var canCancel = wallet && (mine || standing.isOperator || standing.isOwner);
      marketCancelBtn.classList.toggle("hidden", !canCancel);
      marketIntro.textContent = !wallet
        ? "Connect a wallet to buy this name."
        : mine
          ? "This is your listing."
          : "This name is for sale. Buying moves it to your wallet at once.";
      return;
    }

    marketListed.classList.add("hidden");
    if (!wallet) {
      marketListForm.classList.add("hidden");
      marketIntro.textContent = "This name isn't listed for sale. Connect the wallet that owns it — or an operator wallet it approved — to list it.";
      return;
    }
    if (!standing.isOwner && !standing.isOperator) {
      marketListForm.classList.add("hidden");
      marketIntro.textContent = "This name isn't listed for sale, and your connected wallet doesn't own it or act for its owner, so it can't list it.";
      return;
    }
    marketIntro.textContent = standing.isOwner
      ? "You own " + label + ".arc — you can list it for sale."
      : "You're acting for " + label + ".arc as an approved operator and can list it for its owner.";
    marketListForm.classList.remove("hidden");
    var approved = await registry.isApprovedForAll(owner, CFG.MARKETPLACE_ADDRESS);
    marketApproveBtn.classList.toggle("hidden", approved);
    marketListBtn.disabled = !approved;
    if (!approved) {
      marketStatus.textContent = "One step first: the marketplace needs the owner's one-time approval to complete a sale. Approve it above, then the listing can be placed.";
    }
  }

  function maybeShowMarketPanel() { refreshMarket(); }

  // ---------- Release (an expired name returns to the pool) ----------
  // The Registrar's lifecycle state 3 means the two-year term from last
  // use has fully passed: the name still shows an owner, but anyone may
  // call release(label) — permissionless, gas only — and the name then
  // reads available at the standard quote.
  async function refreshRelease() {
    if (!lastLookup || lastLookup.available || !lastLookup.node) {
      releasePanel.classList.add("hidden");
      return;
    }
    try {
      var state = await registrar.lifecycleState(lastLookup.node);
      if (Number(state) !== 3) {
        releasePanel.classList.add("hidden");
        return;
      }
      releasePanel.classList.remove("hidden");
      releaseStatus.textContent = "";
    } catch (e) {
      releasePanel.classList.add("hidden");
    }
  }

  function maybeShowReleasePanel() { refreshRelease(); }

  releaseBtn.addEventListener("click", async function () {
    if (!lastLookup || lastLookup.available) return;
    if (!wallet) {
      releaseStatus.textContent = "Connect a wallet first — any wallet can release this name; the call costs only the network fee, and the name does not go to the wallet that releases it.";
      return;
    }
    var label = lastLookup.label;
    releaseBtn.disabled = true;
    try {
      var registrarSigned = new ethers.Contract(CFG.REGISTRAR_ADDRESS, REGISTRAR_ABI, wallet.signer);
      releaseStatus.textContent = "Your wallet will ask you to confirm releasing " + label + ".arc back to the pool.";
      var tx = await registrarSigned.release(label);
      releaseStatus.innerHTML = "Release sent — waiting for confirmation… <span class='mono'>" + tx.hash + "</span>";
      await tx.wait();
      releaseStatus.textContent = "";
      releasePanel.classList.add("hidden");
      // Re-run the lookup: the name now reads available at the standard quote.
      labelInput.value = label;
      lookupForm.requestSubmit();
    } catch (e) {
      releaseStatus.textContent = "The release did not go through: " + contractErrText(e);
    } finally {
      releaseBtn.disabled = false;
    }
  });

  marketApproveBtn.addEventListener("click", async function () {
    if (!wallet || !lastLookup || lastLookup.available) return;
    marketApproveBtn.disabled = true;
    try {
      var registrySigned = new ethers.Contract(CFG.REGISTRY_ADDRESS, REGISTRY_ABI, wallet.signer);
      marketStatus.textContent = "Your wallet will ask you to confirm approving the marketplace to complete sales for the owner of " + lastLookup.label + ".arc.";
      var tx = await registrySigned.setApprovalForAll(CFG.MARKETPLACE_ADDRESS, true);
      marketStatus.innerHTML = "Approval sent — waiting for confirmation… <span class='mono'>" + tx.hash + "</span>";
      await tx.wait();
      marketStatus.textContent = "✓ The marketplace is approved. The listing can be placed now.";
      await refreshMarket();
    } catch (e) {
      marketStatus.textContent = "The approval failed: " + contractErrText(e);
    } finally {
      marketApproveBtn.disabled = false;
    }
  });

  marketListBtn.addEventListener("click", async function () {
    if (!wallet || !lastLookup || lastLookup.available) return;
    var label = lastLookup.label;
    var raw = marketPriceInput.value.trim();
    var price;
    try { price = ethers.parseEther(raw); } catch (e) { price = 0n; }
    if (price <= 0n) { marketStatus.textContent = "Enter a price above zero."; return; }
    marketListBtn.disabled = true;
    try {
      var marketSigned = new ethers.Contract(CFG.MARKETPLACE_ADDRESS, MARKETPLACE_ABI, wallet.signer);
      marketStatus.textContent = "Your wallet will ask you to confirm listing " + label + ".arc at " + raw + ".";
      var tx = await marketSigned.list(label, price);
      marketStatus.innerHTML = "Listing sent — waiting for confirmation… <span class='mono'>" + tx.hash + "</span>";
      var receipt = await tx.wait();
      marketStatus.innerHTML = "✓ <strong>" + label + ".arc is listed for sale</strong> at " + fmtAmount(price) + ". Tx: <a href='" +
        CFG.EXPLORER_URL + "/tx/" + receipt.hash + "'>" + receipt.hash + "</a>";
      marketPriceInput.value = "";
      labelInput.value = label;
      doLookup({ preventDefault: function () {} });
    } catch (e) {
      marketStatus.textContent = "The listing failed: " + contractErrText(e);
    } finally {
      marketListBtn.disabled = false;
    }
  });

  marketBuyBtn.addEventListener("click", async function () {
    if (!wallet || !lastLookup || lastLookup.available) return;
    var label = lastLookup.label;
    marketBuyBtn.disabled = true;
    try {
      var listing = await marketplace.listingFor(label);
      if (!listing[2]) { marketStatus.textContent = "That listing is no longer active."; await refreshMarket(); return; }
      var price = listing[1];
      var marketSigned = new ethers.Contract(CFG.MARKETPLACE_ADDRESS, MARKETPLACE_ABI, wallet.signer);
      marketStatus.textContent = "Your wallet will ask you to confirm buying " + label + ".arc for " + fmtAmount(price) + ".";
      var tx = await marketSigned.buy(label, { value: price });
      marketStatus.innerHTML = "Purchase sent — waiting for confirmation… <span class='mono'>" + tx.hash + "</span>";
      var receipt = await tx.wait();
      marketStatus.innerHTML = "✓ <strong>" + label + ".arc is yours.</strong> The fee went to the Splitter and the rest to the seller in the same transaction. Tx: <a href='" +
        CFG.EXPLORER_URL + "/tx/" + receipt.hash + "'>" + receipt.hash + "</a>";
      labelInput.value = label;
      doLookup({ preventDefault: function () {} });
    } catch (e) {
      marketStatus.textContent = "The purchase failed: " + contractErrText(e);
    } finally {
      marketBuyBtn.disabled = false;
    }
  });

  marketCancelBtn.addEventListener("click", async function () {
    if (!wallet || !lastLookup || lastLookup.available) return;
    var label = lastLookup.label;
    marketCancelBtn.disabled = true;
    try {
      var marketSigned = new ethers.Contract(CFG.MARKETPLACE_ADDRESS, MARKETPLACE_ABI, wallet.signer);
      marketStatus.textContent = "Your wallet will ask you to confirm cancelling the listing for " + label + ".arc.";
      var tx = await marketSigned.cancelListing(label);
      marketStatus.innerHTML = "Cancellation sent — waiting for confirmation… <span class='mono'>" + tx.hash + "</span>";
      var receipt = await tx.wait();
      marketStatus.innerHTML = "✓ <strong>The listing for " + label + ".arc is cancelled.</strong> Tx: <a href='" +
        CFG.EXPLORER_URL + "/tx/" + receipt.hash + "'>" + receipt.hash + "</a>";
      labelInput.value = label;
      doLookup({ preventDefault: function () {} });
    } catch (e) {
      marketStatus.textContent = "Cancelling the listing failed: " + contractErrText(e);
    } finally {
      marketCancelBtn.disabled = false;
    }
  });

  refreshConnectButton();
})();
