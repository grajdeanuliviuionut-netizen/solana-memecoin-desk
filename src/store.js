'use strict';
/** JSON state persistence at process.env.STATE_PATH (default ./data/state.json). */
const fs = require('fs');
const path = require('path');
const { CONFIG } = require('./config');

// STATE_PATH if set; else /data/state.json when a /data folder exists (Railway volume); else ./data/state.json
function defaultStatePath() {
  try { if (fs.statSync('/data').isDirectory()) return '/data/state.json'; } catch { /* no /data folder */ }
  return path.join(process.cwd(), 'data', 'state.json');
}
const STATE_PATH = path.resolve(process.env.STATE_PATH || defaultStatePath());

function freshState() {
  const now = Date.now();
  return {
    version: 2,
    createdAt: now,
    startBalanceSol: CONFIG.paper.startBalanceSol,
    balanceSol: CONFIG.paper.startBalanceSol, // realised paper balance (closed trades only)
    watchlist: {},     // mint -> { mint, symbol, name, pool, firstSeen, lastSeen, sources }
    market: {},        // mint -> latest DexScreener snapshot
    history: {},       // mint -> [[ts, priceSol], ...] (own 1-min samples, last ~3 h)
    liqHistory: {},    // mint -> [[ts, liquidityUsd], ...] (own samples, last ~90 min; rug shield + LIQ_SHOCK)
    rugcheckCache: {}, // mint -> { at, report }
    openTrades: [],
    closedTrades: [],
    coinMemory: {},    // mint -> { lastTradeAt, stopLossAt, rugBannedAt }
    rugBans: { mints: {}, symbols: {} }, // after a -100%/rug exit: mint banned for good, ticker banned for rugBanSymbolDays
    risk: { day: utcDay(now), dayPnlSol: 0, consecutiveLosses: 0, cooldownUntil: 0, reviewNeeded: false },
    chat: [],
    agents: {},
    decisions: [],     // recent Chief decisions (approve / veto) with reports
    vetoCounts: {},
    reviews: [],
    ai: { day: utcDay(now), calls: 0, failures: 0, blocks: 0 },
    lastDiscoveryAt: null,
    lastMarketAt: null,
    lastMarkAt: null,
    tuner: { overrides: {}, lastRunAt: null, lastAction: null, history: [], byStrategy: {} },
    test: null,          // { id, startedAt, days } – the 7-day strategy test (set on first start)
    strategyRisk: {},    // strategy -> { consecutiveLosses, cooldownUntil, dayPnlSol, day }
    signals: {},         // strategy -> { scanPasses, episodes, passingNow: [mints] }
    signalsHourly: [],   // [{ hour: 'YYYY-MM-DDTHH', <strategy>: { passes, episodes } }]
    freshWatch: {},      // mint -> new pool on the FRESH watch list
    ranges: {},          // mint -> { at, high, low } 24h range for the RANGE strategy (GeckoTerminal hourly candles)
    rangeOwn: {},        // mint -> [[hourStartMs, high, low], ...] own hourly buckets (25 h)
    lastScan: null,
    gateMemory: {},      // mint -> { until, scope, reason } recent structural gate failures (CONFIG.gateMemory)
    manualUnlocks: [],   // one-shot manual strategy unlocks already applied (CONFIG.manualUnlocks)
    lpCache: {},         // pool -> { at, info } LP lock/burn facts (FRESH), 60 s
    lpRejects: null,     // FRESH LP check: unique rejected pools + raw checks (see team.recordLpOutcome)
    seq: 0
  };
}

function utcDay(ts) { return new Date(ts).toISOString().slice(0, 10); }

function load() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
      const base = freshState();
      const merged = Object.assign(base, raw);
      merged.risk = Object.assign(base.risk, raw.risk || {});
      merged.ai = Object.assign(base.ai, raw.ai || {});
      merged.tuner = Object.assign(base.tuner, raw.tuner || {});
      return { state: merged, loaded: true };
    }
  } catch (e) {
    // Keep a copy of the unreadable file instead of silently overwriting it.
    try { fs.copyFileSync(STATE_PATH, `${STATE_PATH}.corrupt-${Date.now()}`); } catch { /* ignore */ }
    console.error(`[store] could not read ${STATE_PATH}: ${e.message} – starting fresh (old file kept as .corrupt)`);
  }
  return { state: freshState(), loaded: false };
}

let pending = false;
function save(state) {
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    const tmp = `${STATE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, STATE_PATH);
    pending = false;
    return true;
  } catch (e) {
    pending = true;
    console.error(`[store] save failed: ${e.message}`);
    return false;
  }
}

module.exports = { load, save, freshState, utcDay, STATE_PATH, defaultStatePath, isPending: () => pending };
