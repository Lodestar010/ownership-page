"use strict";
/*
 * Ownership gateway — the public door (DJ's build order, 2026-12-31).
 *
 * Anyone with an ordinary browser enters a name and lands on what it
 * points to. The door reads the name's resolver and content hash from
 * the contracts and serves the pointed content. The visitor needs no
 * wallet and touches no chain; the reads below are read-only calls.
 *
 * Contract facts come from the project's deployment record, pushed
 * into the block below by tools/sync.py — never edited by hand.
 */
var GATEWAY_CONFIG = {
  REGISTRY_ADDRESS: "0x8aD3CF057009c5cf5b3409e916aeF8244c0511e8",
  RESOLVER_ADDRESS: "0xB3c7403D6F718973852085481b0c88b005BfDa71",
  CHAIN_ID: 5042002,
  RPC_URL: "https://rpc.testnet.arc.io"
};

var REGISTRY_ABI = [
  "function resolver(bytes32 node) view returns (address)",
  "function owner(bytes32 node) view returns (address)"
];
var RESOLVER_ABI = [
  "function contenthash(bytes32 node) view returns (bytes)"
];

function nodeForLabel(label) {
  var labelHash = ethers.keccak256(ethers.toUtf8Bytes(label));
  return ethers.keccak256(ethers.concat([ethers.ZeroHash, labelHash]));
}

// CIDv1 bytes -> the "bafy..." string (multibase base32, lower, no padding).
var B32 = "abcdefghijklmnopqrstuvwxyz234567";
function cidString(cidBytes) {
  var out = "b", bits = 0, acc = 0;
  for (var i = 0; i < cidBytes.length; i++) {
    acc = (acc << 8) | cidBytes[i]; bits += 8;
    while (bits >= 5) { bits -= 5; out += B32[(acc >> bits) & 31]; }
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}

// An Ownership content hash is an ENS-style contenthash. The ipfs form
// is 0xe301 followed by CIDv1 bytes (01 70 <multihash>).
function contenthashToCid(hash) {
  if (!hash || hash === "0x") return null;
  var hex = hash.slice(2).toLowerCase();
  if (hex.slice(0, 4) !== "e301") return null;
  var bytes = ethers.getBytes("0x" + hex.slice(4));
  if (bytes.length < 3 || bytes[0] !== 1) return null;
  return cidString(bytes);
}

var IPFS_DOORS = [
  function (cid) { return "https://" + cid + ".ipfs.dweb.link/"; },
  function (cid) { return "https://ipfs.io/ipfs/" + cid + "/"; }
];

function setStatus(msg) {
  var el = document.getElementById("gw-status");
  if (el) el.textContent = msg;
}

async function serveName(rawName) {
  var label = (rawName || "").trim().toLowerCase().replace(/\.arc$/, "");
  if (!label) { setStatus("Enter a name to visit it."); return; }
  setStatus("Looking up " + label + ".arc…");
  var provider = new ethers.JsonRpcProvider(GATEWAY_CONFIG.RPC_URL, GATEWAY_CONFIG.CHAIN_ID);
  var registry = new ethers.Contract(GATEWAY_CONFIG.REGISTRY_ADDRESS, REGISTRY_ABI, provider);
  var node = nodeForLabel(label);
  var owner = await registry.owner(node);
  if (owner === ethers.ZeroAddress) {
    setStatus(label + ".arc is not registered, so it points nowhere yet.");
    return;
  }
  var resolverAddr = await registry.resolver(node);
  if (resolverAddr === ethers.ZeroAddress) {
    setStatus(label + ".arc exists but is not pointed at anything yet.");
    return;
  }
  var resolver = new ethers.Contract(resolverAddr, RESOLVER_ABI, provider);
  var hash = await resolver.contenthash(node);
  var cid = contenthashToCid(hash);
  if (!cid) {
    setStatus(label + ".arc exists but is not pointed at any content yet.");
    return;
  }
  setStatus("Found what " + label + ".arc points to — loading it…");
  var lastErr = null;
  for (var i = 0; i < IPFS_DOORS.length; i++) {
    var base = IPFS_DOORS[i](cid);
    try {
      var resp = await fetch(base, { redirect: "follow" });
      if (!resp.ok) throw new Error("door answered " + resp.status);
      var html = await resp.text();
      var finalBase = resp.url || base;
      if (!/<base[\s>]/i.test(html)) {
        html = html.replace(/<head([^>]*)>/i, '<head$1><base href="' + finalBase + '">');
      }
      document.open();
      document.write(html);
      document.close();
      return;
    } catch (e) { lastErr = e; }
  }
  setStatus("The content " + label + ".arc points to could not be loaded just now. Please try again in a moment.");
}

document.addEventListener("DOMContentLoaded", function () {
  var form = document.getElementById("gw-form");
  var input = document.getElementById("gw-name");
  if (form) {
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      serveName(input.value).catch(function () {
        setStatus("That lookup could not be completed. Please try again.");
      });
    });
  }
  var q = new URLSearchParams(window.location.search).get("name");
  if (q) {
    if (input) input.value = q;
    serveName(q).catch(function () {
      setStatus("That lookup could not be completed. Please try again.");
    });
  }
});
