require('dotenv').config();
const { ethers } = require('ethers');
const { createHmac } = require('node:crypto');
const axios = require('axios');
const abi = require('./abi.json');
const BackfillManager = require('./backfillManager');
const BlockStorage = require('./blockStorage');
const EventForwarder = require('./eventForwarder');

let provider, contract;
let reconnectAttempts = 0;
const MAX_RECONNECTS = 5;

let lastBlockTime = Date.now();
let backfillManager = null;
let watchdog = null;

// Chain configuration
const LISTENER_CHAIN = process.env.LISTENER_CHAIN || 'unknown';

const FASTAPI_BASE_URL = process.env.FASTAPI_BASE_URL;
const LISTENER_SECRET  = process.env.LISTENER_WEBHOOK_SECRET;



function signBody(timestamp, rawBody) {
  const mac = createHmac('sha256', Buffer.from(LISTENER_SECRET, 'utf8'))
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
  return `v1=${mac}`;
}

async function postSigned(path, payload) {
  const ts  = Math.floor(Date.now() / 1000).toString();
  const raw = JSON.stringify(payload);
  const sig = signBody(ts, raw);

  return axios.post(`${FASTAPI_BASE_URL}${path}`, raw, {
    timeout: 30000,
    headers: {
      'Content-Type': 'application/json',
      'X-EP-Timestamp': ts,
      'X-EP-Signature': sig,
      'X-EP-Client': 'listener',
    },
  });
}

const forwarder = new EventForwarder({ post: postSigned });

// --- Setup Event Handlers ---
// Live events carry the hash on event.log; events from queryFilter (backfill) carry it on the event itself.
const txHash = (event) => (event.log?.transactionHash || event.transactionHash || '').toString();

function handleOrderCreated(...args) {
  const event = args[args.length - 1];
  const orderId = event.args?.orderId?.toString() || '';
  return forwarder.forward('created', orderId, '/events/order-created', {
    orderId,
    requester: event.args?.requester || '',
    token: event.args?.token || '',
    amount: event.args?.amount?.toString() || '0',
    messageHash: event.args?.messageHash || '',
    orderType: Number(event.args?.orderType ?? 0),
    transactionHash: txHash(event),
  });
}

function handleOrderSettled(...args) {
  const event = args[args.length - 1];
  const orderId = event.args?.orderId?.toString() || event.args?.[0]?.toString() || '';
  return forwarder.forward('settled', orderId, '/events/order-settled', { orderId, transactionHash: txHash(event) || null });
}

function handleOrderRefunded(...args) {
  const event = args[args.length - 1];
  const orderId = event.args?.orderId?.toString() || event.args?.[0]?.toString() || '';
  return forwarder.forward('refunded', orderId, '/events/order-refunded', { orderId, transactionHash: txHash(event) || null });
}

// --- Reconnection Logic ---
function reconnectWithBackoff() {
  if (reconnectAttempts >= MAX_RECONNECTS) {
    console.error("🛑 Max reconnection attempts reached. Exiting.");
    reconnectAttempts = 0;
  }

  const delay = Math.min(5000 * 2 ** reconnectAttempts, 30000);
  console.warn(`🔁 Reconnecting in ${delay / 1000}s... (Attempt ${reconnectAttempts + 1})`);
  setTimeout(() => {
    reconnectAttempts++;
    setupListeners();
  }, delay);
}

// --- Setup Listeners ---
function setupListeners() {
  console.log("🔧 Initializing provider and listeners...");
  
  // Clean up old storage files on startup (senior dev practice)
  BlockStorage.cleanupOldFiles();
  
  provider = new ethers.WebSocketProvider(process.env.RPC_WS_URL);
  contract = new ethers.Contract(process.env.CONTRACT_ADDRESS, abi, provider);
  
  // Initialize backfill manager
  backfillManager = new BackfillManager(contract, LISTENER_CHAIN);
  backfillManager.initialize();

  contract.removeAllListeners(); 
  console.log("🧹 Removed existing listeners.");

  // Keep-alive
  provider.on("block", async (blockNumber) => {
    console.log("💓 New block:", blockNumber);
    lastBlockTime = Date.now();
    
    // Handle backfill through the BackfillManager
    if (backfillManager) {
      await backfillManager.handleNewBlock(blockNumber, {
        handleOrderCreated,
        handleOrderSettled,
        handleOrderRefunded
      });
    }
  });

  // Reconnect if no blocks are received for 60s
  clearInterval(watchdog);
  watchdog = setInterval(() => {
    if (Date.now() - lastBlockTime > 60000) {
      console.warn("⚠️ No blocks for 60s. Forcing reconnect...");
      provider.destroy?.(); // ethers v6
      setupListeners(); // Reinitialize
    }
  }, 30000);

  provider._websocket?.on("open", () => {
    reconnectAttempts = 0;
    console.log("✅ WebSocket connected");
  });

  provider._websocket?.on("close", (code, reason) => {
    console.warn(`⚠️ WebSocket closed: ${code} - ${reason}`);
    reconnectWithBackoff();
  });

  provider._websocket?.on("error", (err) => {
    console.error("❌ WebSocket error:", err.message);
  });

  // Register event listeners
  contract.on("OrderCreated", handleOrderCreated);
  contract.on("OrderSettled", handleOrderSettled);
  contract.on("OrderRefunded", handleOrderRefunded);

  console.log("🟢 Listeners registered. Awaiting events...");
}

// ──────────────────────────────────────────────────────────────
// Health endpoint
// ──────────────────────────────────────────────────────────────
const express = require('express');
const healthApp = express();
const healthPort = process.env.HEALTH_PORT || 3000;

healthApp.get('/healthz', (_req, res) => {
  const isStale = Date.now() - lastBlockTime > 60000;
  res.status(isStale ? 503 : 200).json({
    status: isStale ? 'stale' : 'ok',
    forwarded: forwarder.sent,
    forwardFailed: forwarder.failed,
    lastBlock: lastBlockTime,
    uptime: process.uptime(),
  });
});


healthApp.listen(healthPort, () => {
  console.log(`🩺 Health check listening on port ${healthPort}`);
});

setupListeners();
