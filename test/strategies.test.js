'use strict';
// Offline tests for the 7-day, four-strategy test: flush rebound, big-coin range, fresh pools, the shared
// wallet with per-strategy accounting, per-strategy loss pauses, signals and per-strategy TUNER limits.
// No network calls: fetch is stubbed. PAPER ONLY.
const os = require('os');
const path = require('path');
const fs = require('fs');
process.env.STATE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'smd-strat-')), 'state.json');

const test = require('node:test');
const assert = require('node:assert/strict');
const { CONFIG } = require('../src/config');

// Owner 2 Dec 2026 raised live sizes/limits (fb41ab0). The offline fixtures below were written for the
// earlier numbers (stubbed quotes for a 0.1 SOL buy), so pin those here; the live values are checked
// separately at the end of desk.test.js (6 Dec 2026 live values).
const LIVE_CFG = {
  pullback: CONFIG.strategies.pullback.sizeSol, pullbackEnabled: CONFIG.strategies.pullback.enabled, flush: CONFIG.strategies.flush.sizeSol, fresh: CONFIG.strategies.fresh.sizeSol,
  maxSolInTrades: CONFIG.risk.maxSolInTrades, dailyLossLimitSol: CONFIG.risk.dailyLossLimitSol, reviewBalanceSol: CONFIG.risk.reviewBalanceSol
};
CONFIG.strategies.pullback.sizeSol = 0.1; CONFIG.strategies.flush.sizeSol = 0.1; CONFIG.strategies.fresh.sizeSol = 0.025;
CONFIG.strategies.pullback.enabled = true; // paused live since 5 Dec 2026; these tests exercise its rules
CONFIG.risk.maxSolInTrades = 0.3; CONFIG.risk.dailyLossLimitSol = -0.2; CONFIG.risk.reviewBalanceSol = 1.5;
const S = require('../src/strategies');
const http = require('../src/http');
const store = require('../src/store');
const tuner = require('../src/tuner');
const { tradesToCsv, strategyResults } = require('../src/stats');

const MIN = 60000;
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const F = CONFIG.strategies.flush; const RG = CONFIG.strategies.range; const FR = CONFIG.strategies.fresh;

// ---------- FLUSH REBOUND ----------
// 60 min: flat at 1.00, a dump to 0.85 (-15%) ending 10 min ago, now 0.865 (+1.8% off the low)
function flushHistory() {
  const h = [];
  for (let i = 70; i >= 1; i--) {
    let p = 1.0;
    if (i <= 30 && i > 10) p = 1.0 - (30 - i) * 0.0075; // to 0.85
    if (i <= 10) p = 0.85 + (10 - i) * 0.0015;
    h.push([NOW - i * MIN, p]);
  }
  return h;
}
const flushMarket = () => ({ priceNative: 0.865, liquidityUsd: 300000, pairCreatedAt: NOW - 10 * 1440 * MIN,
  volume1h: 120000, volume24h: 960000, buys5m: 60, sells5m: 40, m5: 0.8, h1: -13 });

test('flush entry: a heavy-volume 15% dump with buyers back passes', () => {
  const r = S.checkFlush(flushMarket(), flushHistory(), F, NOW);
  assert.equal(r.pass, true, r.reason);
  assert.ok(r.numbers.dropPct >= 14.9);
  assert.equal(r.numbers.volumeMultiple, 3); // 120k vs 960k/24 = 40k
  assert.ok(r.numbers.aboveLowPct >= 1);
});

test('flush entry: each rule is enforced (age, liquidity, drop, heavy volume, buys/sells, 1% off the low, not already rebounded)', () => {
  const h = flushHistory(); const m = flushMarket();
  assert.match(S.checkFlush({ ...m, pairCreatedAt: NOW - 1.5 * 1440 * MIN }, h, F, NOW).reason, /age/);
  assert.match(S.checkFlush({ ...m, liquidityUsd: 70000 }, h, F, NOW).reason, /liquidity/);
  const flat = h.map(([t, p]) => [t, p > 0.95 ? p : 0.95]);
  assert.match(S.checkFlush({ ...m, priceNative: 0.96, h1: -4 }, flat, F, NOW).reason, /drop/);
  assert.match(S.checkFlush({ ...m, volume1h: 70000 }, h, F, NOW).reason, /hourly average/); // 1.75x < 2x
  assert.match(S.checkFlush({ ...m, buys5m: 40, sells5m: 40 }, h, F, NOW).reason, /buys\/sells/);
  assert.match(S.checkFlush({ ...m, priceNative: 0.852 }, h, F, NOW).reason, /above the low/);
  assert.match(S.checkFlush({ ...m, priceNative: 0.93 }, h, F, NOW).reason, /rebound already happened/);
});

test('flush entry: a collapse bigger than maxDropPct (ACR -70.9% in 60 min) is not a flush', () => {
  const h = flushHistory(); const m = flushMarket();
  assert.equal(F.maxDropPct, 30);
  const r = S.checkFlush({ ...m, h1: -70.9 }, h, F, NOW);
  assert.equal(r.pass, false);
  assert.match(r.reason, /collapse/);
  assert.equal(r.stage, 'setup');
  assert.equal(S.checkFlush({ ...m, h1: -29 }, h, F, NOW).pass, true); // a deep but normal flush still passes
});

test('flush exits: +5% take profit, -4% stop, profit lock, out at 30 min if not up, 60-min cap', () => {
  const t = (heldMin, extra = {}) => ({ openedAt: NOW - heldMin * MIN, quoteFailures: 0, ...extra });
  assert.equal(S.decideExitFlush(t(5), 5, F, NOW, 6).reason, 'TAKE_PROFIT');
  assert.equal(S.decideExitFlush(t(5), -4, F, NOW, 6).reason, 'STOP_LOSS');
  assert.equal(S.decideExitFlush(t(5), 1, F, NOW, 6).exit, false);
  assert.equal(S.decideExitFlush(t(30), 0, F, NOW, 6).reason, 'NOT_UP');
  assert.equal(S.decideExitFlush(t(30), -1, F, NOW, 6).reason, 'NOT_UP');
  assert.equal(S.decideExitFlush(t(30), 0.5, F, NOW, 6).exit, false); // up at 30 min: keep
  assert.equal(S.decideExitFlush(t(60), 2, F, NOW, 6).reason, 'TIME_LIMIT');
  assert.equal(S.decideExitFlush({ openedAt: NOW, quoteFailures: 6 }, null, F, NOW, 6).reason, 'QUOTE_FAILED');
  // Profit lock (4 Dec 2026 t31u: floor 1.5 -> 1.0): armed at +2.5%, sells at <= +1%
  assert.equal(F.lockArmPct, 2.5); assert.equal(F.lockFloorPct, 1.0);
  assert.equal(S.decideExitFlush(t(8, { peakPnlPct: 3.87 }), 1.0, F, NOW, 6).reason, 'PROFIT_LOCK');
  assert.equal(S.decideExitFlush(t(8, { peakPnlPct: 3.87 }), 1.5, F, NOW, 6).exit, false);
  assert.equal(S.decideExitFlush(t(8, { peakPnlPct: 2.4 }), 1.5, F, NOW, 6).exit, false); // not armed yet
});

// ---------- BIG-COIN RANGE ----------
// 24h range 1.00 - 1.10; price 1.012 (12% of the range); last 10 min: 1.008 -> 1.005 (prev candle), then 1.006 -> 1.012
function rangeHistory() {
  const h = [];
  for (let i = 20; i >= 1; i--) {
    let p = 1.01;
    if (i <= 9 && i >= 5) p = 1.008 - (9 - i) * 0.00075; // prev candle ends ~1.005
    if (i <= 4) p = 1.006 + (4 - i) * 0.0015;           // latest candle climbs
    h.push([NOW - i * MIN, p]);
  }
  return h;
}
const rangeMarket = () => ({ priceNative: 1.012, liquidityUsd: 2500000, m5: 0.5 });
const rng = { high: 1.10, low: 1.0 };

test('range entry: bottom 20% of the 24h range with a green 5-min candle passes', () => {
  const r = S.checkRange(rangeMarket(), rangeHistory(), rng, RG, NOW);
  assert.equal(r.pass, true, r.reason);
  assert.equal(r.numbers.rangePosPct, 12);
  assert.ok(Math.abs(r.numbers.rangeMid - 1.05) < 1e-9);
});

test('range entry: liquidity, data, width, zone and candle rules are enforced', () => {
  const h = rangeHistory(); const m = rangeMarket();
  assert.match(S.checkRange({ ...m, liquidityUsd: 900000 }, h, rng, RG, NOW).reason, /liquidity/);
  assert.match(S.checkRange(m, h, null, RG, NOW).reason, /no 24h range/);
  assert.match(S.checkRange(m, h, { high: 1.02, low: 1.0 }, RG, NOW).reason, /wide/);
  assert.match(S.checkRange({ ...m, priceNative: 1.03 }, h.map(([t, p]) => [t, p + 0.02]), rng, RG, NOW).reason, /bottom 20/);
  const red = h.map(([t, p], i) => [t, i >= h.length - 4 ? 1.012 - (i - (h.length - 4)) * 0.001 : p]);
  assert.match(S.checkRange({ ...m, priceNative: 1.008 }, red, rng, RG, NOW).reason, /candle|close/);
  assert.match(S.checkRange({ ...m, m5: -0.2 }, h, rng, RG, NOW).reason, /m5/);
  assert.deepEqual(S.rangeFromCandles([[1, 1, 1.2, 0.9, 1], [2, 1, 1.1, 0.95, 1]]), { high: 1.2, low: 0.9 });
});

test('range exits: +3% or the range middle (whichever first), -2.5% stop, 3-h cap', () => {
  const t = (heldMin) => ({ openedAt: NOW - heldMin * MIN, quoteFailures: 0, entry: { rangeMid: 1.05 } });
  assert.equal(S.decideExitRange(t(5), 3, RG, NOW, 6, 1.02).reason, 'TAKE_PROFIT');
  assert.equal(S.decideExitRange(t(5), 1.5, RG, NOW, 6, 1.051).reason, 'RANGE_MID');
  assert.equal(S.decideExitRange(t(5), 1.5, RG, NOW, 6, 1.04).exit, false);
  assert.equal(S.decideExitRange(t(5), -2.5, RG, NOW, 6, 1.0).reason, 'STOP_LOSS');
  assert.equal(S.decideExitRange(t(180), 0.2, RG, NOW, 6, 1.02).reason, 'TIME_LIMIT');
});

// ---------- FRESH POOLS ----------
const freshMarket = () => ({ priceNative: 0.000001, liquidityUsd: 90000, pairCreatedAt: NOW - 20 * MIN, buys1h: 180, sells1h: 80 });

test('fresh entry: 15-60 min old, >= $50k, >= 225 trades, buys/sells >= 1.5', () => {
  const r = S.checkFresh(freshMarket(), FR, NOW);
  assert.equal(r.pass, true, r.reason);
  assert.equal(r.numbers.txnsSinceCreation, 260);
  const m = freshMarket();
  assert.match(S.checkFresh({ ...m, pairCreatedAt: NOW - 14 * MIN }, FR, NOW).reason, /< 15/);
  assert.match(S.checkFresh({ ...m, pairCreatedAt: NOW - 61 * MIN }, FR, NOW).reason, /> 60/);
  assert.match(S.checkFresh({ ...m, liquidityUsd: 49000 }, FR, NOW).reason, /liquidity/);
  assert.match(S.checkFresh({ ...m, buys1h: 140, sells1h: 80 }, FR, NOW).reason, /220 trades/);
  assert.match(S.checkFresh({ ...m, buys1h: 180, sells1h: 130 }, FR, NOW).reason, /buys\/sells/);
});

test('fresh discovery: DexScreener pairs are parsed and filtered (age, reserve, Solana SOL pair)', () => {
  const { SOL_MINT } = require('../src/config');
  const pair = (ageMin, reserve, extra = {}) => Object.assign({
    chainId: 'solana', pairAddress: 'DsPool1', dexId: 'pumpswap', pairCreatedAt: NOW - ageMin * MIN,
    liquidity: { usd: reserve },
    baseToken: { address: 'NewMint111', symbol: 'NEW' },
    quoteToken: { address: SOL_MINT, symbol: 'SOL' }
  }, extra);
  const f = S.freshMintFromDsPair(pair(8, 20000), NOW, FR, SOL_MINT);
  assert.equal(f.mint, 'NewMint111'); assert.equal(f.symbol, 'NEW'); assert.equal(f.dsPool, 'DsPool1');
  assert.equal(S.freshMintFromDsPair(pair(70, 20000), NOW, FR, SOL_MINT), null);
  assert.equal(S.freshMintFromDsPair(pair(8, 5000), NOW, FR, SOL_MINT), null);
  assert.equal(S.freshMintFromDsPair(pair(8, 20000, { chainId: 'ethereum' }), NOW, FR, SOL_MINT), null);
});

test('fresh discovery: GeckoTerminal new pools are parsed and filtered (age, reserve, Solana base token)', () => {
  const pool = (ageMin, reserve) => ({ attributes: { address: 'Pool1', name: 'NEW / SOL', pool_created_at: new Date(NOW - ageMin * MIN).toISOString(), reserve_in_usd: String(reserve) },
    relationships: { base_token: { data: { id: 'solana_NewMint111' } }, quote_token: { data: { id: 'solana_So11111111111111111111111111111111111111112' } } } });
  const f = S.freshFromGtPool(pool(3, 20000), NOW, FR);
  assert.equal(f.mint, 'NewMint111'); assert.equal(f.symbol, 'NEW'); assert.equal(f.quote, 'So11111111111111111111111111111111111111112');
  assert.equal(S.freshFromGtPool(pool(70, 20000), NOW, FR), null);
  assert.equal(S.freshFromGtPool(pool(3, 5000), NOW, FR), null);
});

test('fresh exits: profit lock once +5% then sell at <= +1%, -10% stop, half sold at +15%, trail, 45-min cap', () => {
  const t = (heldMin, extra = {}) => ({ openedAt: NOW - heldMin * MIN, quoteFailures: 0, sizeSol: 0.025, ...extra });
  assert.equal(FR.lockArmPct, 5); assert.equal(FR.lockFloorPct, 1);
  // Armed lock: peaked +7.24% (like INF / 42), now +1% or worse -> PROFIT_LOCK, including a later -12% print
  assert.equal(S.decideExitFresh(t(1, { peakPnlPct: 7.24 }), 1, null, FR, NOW, 6).reason, 'PROFIT_LOCK');
  assert.equal(S.decideExitFresh(t(1, { peakPnlPct: 7.24 }), -12, null, FR, NOW, 6).reason, 'PROFIT_LOCK');
  assert.equal(S.decideExitFresh(t(1, { peakPnlPct: 7.24 }), 1.1, null, FR, NOW, 6).exit, false); // still above the floor
  assert.equal(S.decideExitFresh(t(1, { peakPnlPct: 4.9 }), 0.5, null, FR, NOW, 6).exit, false); // never armed
  assert.equal(S.decideExitFresh(t(2), -10, null, FR, NOW, 6).reason, 'STOP_LOSS');
  const half = S.decideExitFresh(t(2, { peakPnlPct: 15 }), 15, null, FR, NOW, 6);
  assert.equal(half.partial, true); assert.equal(half.exit, false); // +15% takes the partial, not the lock
  const after = t(10, { partials: [{ sol: 0.0287 }], legPeakPct: 25 });
  assert.equal(S.decideExitFresh(after, 14, 16, FR, NOW, 6).exit, false);          // 9 points off the peak
  assert.equal(S.decideExitFresh(after, 12, 15, FR, NOW, 6).reason, 'TRAIL_STOP'); // 10 points off (rest peak < +30%)
  // Still in profit at the 45-min cap: do not hard-exit (QI #2 was +21% at its peak). Trail off the peak instead.
  assert.equal(S.decideExitFresh(t(45, { peakPnlPct: 21.16 }), 21.16, null, FR, NOW, 6).exit, false);
  assert.equal(S.decideExitFresh(t(45, { peakPnlPct: 21.16 }), 11.16, null, FR, NOW, 6).reason, 'TRAIL_STOP');
  assert.equal(S.decideExitFresh(t(45, { peakPnlPct: 3 }), 0, null, FR, NOW, 6).reason, 'TIME_LIMIT');
  assert.equal(S.decideExitFresh(t(45), -1, null, FR, NOW, 6).reason, 'NO_PROGRESS'); // 7 Dec: peak < +3% after 30 min
  // P&L with a partial: 3 network fees, both sell amounts
  const pnl = S.tradePnl({ sizeSol: 0.05, realisedSol: 0.0287, partials: [{}] }, 0.03, 0.0001);
  assert.ok(Math.abs(pnl.pnlSol - (0.0287 + 0.03 - 0.0003 - 0.05)) < 1e-12);
  assert.deepEqual(S.splitRaw('1000001', 0.5), { part: '500000', rest: '500001' });
});

// ---------- Desk: one shared wallet, per-strategy accounting and pauses ----------
function stubFetch(opts) {
  const seen = [];
  const f = async (url, init) => {
    const u = String(url); seen.push(u);
    if (u.includes('rugcheck')) {
      const mint = /tokens\/([^/]+)\/report/.exec(u)[1];
      const base = { mintAuthority: null, freezeAuthority: null, rugged: false, topHolders: Array.from({ length: 10 }, () => ({ pct: 2 })),
        markets: [{ pubkey: `Pool-${mint}`, marketType: 'pump_fun_amm', lp: { lpLockedPct: opts.lpPct ? opts.lpPct(mint) : 100, lpTotalSupply: 1000 } }],
        graphInsidersDetected: 0, insiderNetworks: [], risks: [], tokenMeta: { mutable: false }, creator: null };
      return { status: 200, ok: true, json: async () => (opts.rugcheck ? opts.rugcheck(mint, base) : base) };
    }
    if (opts.rpc && u.includes('mainnet-beta')) return opts.rpc(init);
    if (u.includes('inputMint=So111')) {
      const amt = Number(/amount=(\d+)/.exec(u)[1]);
      return { status: 200, ok: true, json: async () => ({ outAmount: String(amt * 50), priceImpactPct: '0.001' }) };
    }
    const amt = Number(/amount=(\d+)/.exec(u)[1]);
    return { status: 200, ok: true, json: async () => ({ outAmount: String(Math.floor(amt / 50 * opts.sellRatio())) }) };
  };
  return { f, seen };
}
const sig = (reason) => ({ pass: true, stage: 'signal', reason, numbers: { rangeMid: 1.05 } });

async function withRangeOn(fn) {
  const prev = CONFIG.strategies.range.enabled;
  CONFIG.strategies.range.enabled = true;
  try { return await fn(); } finally { CONFIG.strategies.range.enabled = prev; }
}

async function withDesk(fn, sellRatio = () => 0.996, extra = {}) {
  http._resetForTests();
  CONFIG.cost.reQuoteDelayMs = 0;
  const prevFresh = CONFIG.strategies.fresh.enabled; const prevFlush = CONFIG.strategies.flush.enabled;
  // Tests that buy FRESH leave it on (production is on again as of 6 Dec). freshOff exercises the paused path.
  CONFIG.strategies.fresh.enabled = extra.freshOff ? false : true;
  // FLUSH is disabled in production since 7 Dec (t45u); these desk-mechanics tests use flush trades, so it is switched on here.
  CONFIG.strategies.flush.enabled = extra.flushOff ? false : true;
  const { Desk } = require('../src/team');
  const state = store.freshState();
  const desk = new Desk(state);
  const { f, seen } = stubFetch(Object.assign({ sellRatio }, extra));
  const real = globalThis.fetch; globalThis.fetch = f;
  const add = (mint, extra = {}) => { state.watchlist[mint] = { mint, symbol: mint.slice(0, 4), lastSeen: Date.now(), sources: [] }; state.market[mint] = { mint, symbol: mint.slice(0, 4), priceNative: 1, liquidityUsd: 3e6, pairAddress: `Pool-${mint}`, ...extra }; };
  try { await fn({ desk, state, add, seen }); } finally { CONFIG.strategies.fresh.enabled = prevFresh; CONFIG.strategies.flush.enabled = prevFlush; globalThis.fetch = real; }
}

test('wallet: the four strategies share ONE paper wallet; sizes, cost caps and results are per strategy', async () => {
  await withDesk(async ({ desk, state, add, seen }) => {
    assert.equal(state.test.id, CONFIG.test.id);
    add('FreshMint1'); add('RangeMint1'); add('FlushMint1');
    await desk.chiefConsider({ mint: 'FreshMint1', strategy: 'fresh', signal: sig('fresh ok') });
    await desk.chiefConsider({ mint: 'FlushMint1', strategy: 'flush', signal: sig('flush ok') });
    assert.equal(state.openTrades.length, 2, JSON.stringify(state.decisions));
    const fresh = state.openTrades.find((t) => t.strategy === 'fresh');
    assert.equal(fresh.sizeSol, 0.025);
    assert.ok(seen.some((u) => u.includes('amount=25000000')), 'fresh buy quote is for 0.025 SOL');
    assert.equal(state.openTrades.find((t) => t.strategy === 'flush').sizeSol, 0.1);
    // range: same 0.4% round trip but range's own 0.5% cap passes; a 0.6% round trip fails range (cap 0.5%)
    await withRangeOn(async () => {
      await withDesk(async (d2) => {
        d2.add('RangeMint2');
        await d2.desk.chiefConsider({ mint: 'RangeMint2', strategy: 'range', signal: sig('range ok') });
        assert.equal(d2.state.openTrades.length, 0);
        assert.match(d2.state.decisions[d2.state.decisions.length - 1].reason, /COST vetoed.*> 0.5%/);
      }, () => 0.994);
    });
    // flush accepts 0.6% (cap 0.8%) – shown by the flush trade opened above at 0.4%; per-strategy results:
    const st = desk.status();
    assert.equal(st.wallet.startBalanceSol, 2);
    assert.equal(st.strategies.fresh.openTrades, 1);
    assert.equal(st.strategies.flush.openTrades, 1);
    assert.equal(st.strategies.range.openTrades, 0);
    assert.equal(st.strategies.fresh.sizeSol, 0.025);
    assert.equal(st.strategies.fresh.maxRoundTripPct, 2.5);
    assert.equal(st.strategies.range.maxRoundTripPct, 0.5);
    assert.equal(st.strategies.flush.maxRoundTripPct, 0.8);
    assert.equal(st.strategies.pullback.maxRoundTripPct, 0.8);
    assert.equal(st.strategies.range.enabled, false);
    assert.equal(st.strategies.range.buying.allowed, false);
    assert.equal(st.strategies.range.buying.reason, 'disabled');
    assert.ok(['pullback', 'flush', 'range', 'fresh'].every((k) => st.strategies[k]));
  });
});

test('FRESH has its own 2.5% all-in cost cap (quote + network fees); other strategies stay on quote-only 0.8% / 0.5%', async () => {
  const R = require('../src/rules');
  const fee = CONFIG.paper.networkFeeSolPerSwap;
  assert.equal(CONFIG.strategies.fresh.maxRoundTripPct, 2.5);
  assert.equal(CONFIG.strategies.fresh.includeNetworkFeesInRoundTrip, true);
  assert.equal(CONFIG.strategies.fresh.sizeSol, 0.025);
  assert.equal(CONFIG.strategies.pullback.maxRoundTripPct, 0.8);
  assert.equal(CONFIG.strategies.flush.maxRoundTripPct, 0.8);
  assert.equal(CONFIG.strategies.range.maxRoundTripPct, 0.5);
  assert.equal(CONFIG.cost.maxRoundTripPct, 0.8);
  assert.equal(CONFIG.cost.includeNetworkFeesInRoundTrip, false);

  const freshCost = Object.assign({}, CONFIG.cost, {
    maxRoundTripPct: CONFIG.strategies.fresh.maxRoundTripPct,
    includeNetworkFeesInRoundTrip: CONFIG.strategies.fresh.includeNetworkFeesInRoundTrip
  });
  const buy = 25_000_000; // 0.025 SOL
  // 1.6% quote + 0.8% fees = 2.4% all-in, under 2.5%
  assert.equal(R.checkCost(buy, Math.floor(buy * 0.984), freshCost, fee).pass, true);
  // 1.8% quote + 0.8% fees = 2.6% all-in, over 2.5%
  const dear = R.checkCost(buy, Math.floor(buy * 0.982), freshCost, fee);
  assert.equal(dear.pass, false);
  assert.match(dear.reason, /> 2\.5%/);

  // Flush still gates on the quote only: 0.9% fails the 0.8% cap; 0.8% still passes (fees are not in the gate)
  const flushCost = Object.assign({}, CONFIG.cost, { maxRoundTripPct: CONFIG.strategies.flush.maxRoundTripPct });
  assert.equal(R.checkCost(1e8, 0.991e8, flushCost, fee).pass, false);
  assert.equal(R.checkCost(1e8, 0.992e8, flushCost, fee).pass, true);

  // A 1.6% quote would have failed the old 0.8% cap; with the 2.5% all-in cap the trade opens
  await withDesk(async ({ desk, state, add }) => {
    add('FreshMintCap');
    await desk.chiefConsider({ mint: 'FreshMintCap', strategy: 'fresh', signal: sig('fresh ok') });
    assert.equal(state.openTrades.length, 1, JSON.stringify(state.decisions));
    assert.equal(state.openTrades[0].entry.maxRoundTripPct, 2.5);
  }, () => 0.984);

  // 1.8% quote + 0.8% fees = 2.6% all-in, vetoed
  await withDesk(async ({ desk, state, add }) => {
    add('FreshMintDear');
    await desk.chiefConsider({ mint: 'FreshMintDear', strategy: 'fresh', signal: sig('fresh ok') });
    assert.equal(state.openTrades.length, 0);
    assert.match(state.decisions[state.decisions.length - 1].reason, /COST vetoed.*> 2\.5%/);
  }, () => 0.982);

  // Flush is unchanged: a 0.9% quote is still vetoed at the 0.8% quote-only cap
  await withDesk(async ({ desk, state, add }) => {
    add('FlushMintDear');
    await desk.chiefConsider({ mint: 'FlushMintDear', strategy: 'flush', signal: sig('flush ok') });
    assert.equal(state.openTrades.length, 0);
    assert.match(state.decisions[state.decisions.length - 1].reason, /COST vetoed.*> 0\.8%/);
  }, () => 0.991);
});

test('wallet: shared max 3 open across strategies; a 3-loss streak pauses only that strategy', async () => {
  await withDesk(async ({ desk, state, add }) => {
    const now = Date.now();
    // three flush losses -> flush paused 3 h, range keeps trading
    for (let i = 0; i < 3; i++) {
      const t = { id: `L${i}`, mint: `Old${i}`, symbol: 'OLD', strategy: 'flush', openedAt: now, sizeSol: 0.1, tokensRaw: '1', lastQuoteSol: 0.095, partials: [], realisedSol: 0, entry: {} };
      state.openTrades.push(t);
      desk.paperSell(t, { reason: 'STOP_LOSS', note: 'test' }, now);
    }
    assert.ok(state.strategyRisk.flush.cooldownUntil > now);
    assert.equal(state.risk.cooldownUntil, 0); // no desk-wide pause
    assert.ok(Math.abs(state.balanceSol - (2 - 3 * 0.0052)) < 1e-9); // one wallet
    assert.ok(Math.abs(state.risk.dayPnlSol + 3 * 0.0052) < 1e-9);  // shared daily P&L
    add('FlushMintX'); add('RangeMintA'); add('RangeMintB'); add('FreshMintC'); add('FreshMintD');
    await desk.chiefConsider({ mint: 'FlushMintX', strategy: 'flush', signal: sig('flush ok') });
    assert.match(state.decisions[state.decisions.length - 1].reason, /RISK vetoed: strategy loss-streak pause/);
    await withRangeOn(async () => {
      await desk.chiefConsider({ mint: 'RangeMintA', strategy: 'range', signal: sig('range ok') });
      await desk.chiefConsider({ mint: 'RangeMintB', strategy: 'range', signal: sig('range ok') });
    });
    await desk.chiefConsider({ mint: 'FreshMintC', strategy: 'fresh', signal: sig('fresh ok') });
    assert.equal(state.openTrades.length, 3);
    await desk.chiefConsider({ mint: 'FreshMintD', strategy: 'fresh', signal: sig('fresh ok') });
    assert.equal(state.openTrades.length, 3);
    assert.match(state.decisions[state.decisions.length - 1].reason, /3 trades open \(max 3\)/);
    const st = desk.status();
    assert.equal(st.strategies.flush.trades, 3);
    assert.equal(st.strategies.flush.risk.paused, true);
    assert.equal(st.strategies.range.risk.paused, false);
    assert.equal(st.strategies.flush.buying.allowed, false);
    assert.ok(Math.abs(st.strategies.flush.pnlSol + 0.0156) < 1e-9);
    assert.equal(st.strategies.flush.winRatePct, 0);
    assert.ok(Math.abs(st.strategies.flush.avgPctPerTrade + 5.2) < 1e-9);
  });
});

test('fresh in the desk: half sold at +15% with its own quote, the rest trails and closes with 3 fees', async () => {
  let ratio = 0.996;
  await withDesk(async ({ desk, state, add }) => {
    add('FreshMintP');
    await desk.chiefConsider({ mint: 'FreshMintP', strategy: 'fresh', signal: sig('fresh ok') });
    assert.equal(state.openTrades.length, 1);
    ratio = 1.25; await desk.runMark(); // +24.6% -> partial
    const t = state.openTrades[0];
    assert.equal(t.partials.length, 1);
    assert.equal(BigInt(t.tokensLeftRaw) * 2n, BigInt(t.tokensRaw));
    ratio = 1.35; await desk.runMark();  // rest peaks at +35% (runner: trail 18 points)
    ratio = 1.15; await desk.runMark();  // rest falls 20 points -> TRAIL_STOP
    assert.equal(state.openTrades.length, 0);
    const c = state.closedTrades[state.closedTrades.length - 1];
    assert.equal(c.exitReason, 'TRAIL_STOP');
    assert.ok(Math.abs(c.feesSol - 0.0003) < 1e-12);
    const expected = 0.0125 * 1.25 + 0.0125 * 1.15 - 0.0003 - 0.025;
    assert.ok(Math.abs(c.pnlSol - expected) < 1e-6, `${c.pnlSol} vs ${expected}`);
    const csv = tradesToCsv([c]).trim().split('\n');
    assert.match(csv[0], /^coin,strategy,/); assert.match(csv[0], /,legacy,partial_sells,partial_sell_sol,/);
    assert.match(csv[1], /^Fres,fresh,FreshMintP,/);
  }, () => ratio);
});

test('test start: earlier trades are tagged legacy and left out of the per-strategy comparison; day X of 7', async () => {
  const { Desk } = require('../src/team');
  const state = store.freshState();
  const old = { id: 'old', symbol: 'OLD', mint: 'M', strategy: 'momentum', openedAt: Date.now() - 86400000, closedAt: Date.now() - 86000000, sizeSol: 0.1, pnlSol: 0.01, pnlPct: 10, exitReason: 'TAKE_PROFIT' };
  state.closedTrades.push(old);
  state.risk.dayPnlSol = -0.25; // a same-day loss from the previous window must not freeze the new daily stop
  const desk = new Desk(state);
  assert.equal(state.risk.dayPnlSol, 0);
  assert.equal(old.legacy, true);
  assert.ok(state.chat.some((m) => /7-day test .+ started/.test(m.text)));
  const st = desk.status();
  assert.equal(st.test.label, 'day 1 of 7'); assert.equal(st.test.complete, false); assert.equal(st.test.legacyTrades, 1);
  assert.equal(st.strategies.pullback.trades, 0);
  assert.equal(st.stats.allTime.trades, 1); // still in the history
  assert.deepEqual(S.testDay({ startedAt: 1, days: 7 }, 7 * 86400000 + 2).complete, true);
  assert.equal(S.testDay({ startedAt: 1, days: 7 }, 2.5 * 86400000).label, 'day 3 of 7');
  // restart with the same test id does not restart the test
  const startedAt = state.test.startedAt;
  new Desk(state);
  assert.equal(state.test.startedAt, startedAt);
  const r = strategyResults([old], [], state.test, ['pullback'], () => true);
  assert.equal(r.pullback.trades, 0);
});

test('signals: entry-rule passes are counted per strategy (scan passes + new episodes), with an hourly bucket', async () => {
  await withRangeOn(async () => await withDesk(async ({ desk, state }) => {
    const now = Date.now();
    const mintR = 'RangeSig1'; const mintF = 'FreshSig1';
    state.watchlist[mintR] = { mint: mintR, symbol: 'RNG', lastSeen: now, sources: [] };
    const h = []; for (let i = 20; i >= 1; i--) { let p = 1.01; if (i <= 9 && i >= 5) p = 1.008 - (9 - i) * 0.00075; if (i <= 4) p = 1.006 + (4 - i) * 0.0015; h.push([now - i * MIN, p]); }
    state.history[mintR] = h;
    state.market[mintR] = { mint: mintR, symbol: 'RNG', priceNative: 1.012, liquidityUsd: 2.5e6, m5: 0.5, volume24h: 5e6, pairCreatedAt: now - 30 * 86400000, pairAddress: 'P1' };
    state.ranges[mintR] = { at: now, high: 1.10, low: 1.0 };
    state.freshWatch[mintF] = { mint: mintF, poolCreatedAt: now - 20 * MIN, pinned: true, pool: 'PoolF1' };
    state.market[mintF] = { mint: mintF, symbol: 'FRS', priceNative: 1e-6, liquidityUsd: 100000, pairCreatedAt: now - 20 * MIN, buys1h: 190, sells1h: 80, pairAddress: 'PoolF1' };
    state.risk.dayPnlSol = -0.5; // shared daily stop: signals are still counted, no buys
    await desk.scanForEntries();
    await desk.scanForEntries();
    assert.equal(state.signals.range.scanPasses, 2);
    assert.equal(state.signals.range.episodes, 1);
    assert.equal(state.signals.fresh.scanPasses, 2);
    assert.equal(state.signals.flush.scanPasses, 0);
    assert.equal(state.openTrades.length, 0);
    const b = state.signalsHourly[state.signalsHourly.length - 1];
    assert.equal(b.range.passes, 2); assert.equal(b.fresh.episodes, 1);
    assert.equal(state.lastScan.signals.range, 1);
    const st = desk.status();
    assert.equal(st.strategies.range.signals.scanPasses, 2);
    assert.equal(st.strategies.fresh.signals.episodes, 1);
  }));
});

test('TUNER per strategy: own floors/ceilings, waits 3 h after the test start, never touches size, cost caps or risk', async (tc) => {
  const prevFlushOn = CONFIG.strategies.flush.enabled; CONFIG.strategies.flush.enabled = true; // flush is off in production since 7 Dec
  tc.after(() => { CONFIG.strategies.flush.enabled = prevFlushOn; });
  const { Desk } = require('../src/team');
  const snapEntry = tuner.snapshot(CONFIG.entry, CONFIG.tuner.knobs);
  const snaps = Object.fromEntries(Object.entries(CONFIG.tuner.strategyKnobs).map(([k, kn]) => [k, tuner.snapshot(CONFIG.strategies[k], kn)]));
  try {
    const state = store.freshState();
    const desk = new Desk(state);
    state.test.strategies = ['flush', 'fresh', 'breakout']; // flush left the window on 7 Dec; this test covers its knobs
    const t0 = state.test.startedAt;
    desk.runTuner(t0 + 60 * MIN); // 1 h in: hold for everyone
    assert.equal(CONFIG.strategies.flush.minDropPct, 12);
    assert.ok(state.chat.some((m) => /\[flush\] No change/.test(m.text)));
    for (let i = 0; i < 30; i++) desk.runTuner(t0 + (4 + i) * 60 * MIN);
    assert.equal(CONFIG.strategies.flush.minDropPct, 12);           // cycle 2: flush floors = written rules
    assert.equal(CONFIG.strategies.flush.heavyVolumeMultiple, 2);
    assert.equal(CONFIG.strategies.flush.minBuySellRatio5m, 1.2);
    assert.equal(CONFIG.strategies.flush.minAboveLowPct, 1);
    assert.equal(CONFIG.strategies.flush.minLiquidityUsd, 80000);
    assert.equal(CONFIG.strategies.range.bottomZonePct, 20);       // cycle 2: can't loosen past the official rules
    assert.equal(CONFIG.strategies.range.minRangeWidthPct, 3);
    assert.equal(CONFIG.strategies.range.minLiquidityUsd, 1000000);
    // FRESH is on again; knobs stay on the written floors (loosen is a no-op at the floor).
    assert.equal(CONFIG.strategies.fresh.minTxns, 225);
    assert.equal(CONFIG.strategies.fresh.minLiquidityUsd, 50000);
    assert.equal(CONFIG.entry.minLiquidityUsd, 80000);
    assert.equal(CONFIG.strategies.range.maxRoundTripPct, 0.5);
    assert.equal(CONFIG.strategies.fresh.sizeSol, 0.025);
    assert.equal(CONFIG.risk.maxOpenTrades, 3);
    assert.ok(!state.chat.some((m) => /\[fresh\] Loosened/.test(m.text)));
    // restart re-applies each strategy's overrides
    const saved = JSON.parse(JSON.stringify(state.tuner));
    for (const [k, snap] of Object.entries(snaps)) for (const [p, v] of Object.entries(snap)) tuner.setPath(CONFIG.strategies[k], p, v);
    const s2 = store.freshState(); s2.tuner = saved; s2.test = state.test;
    new Desk(s2);
    assert.equal(CONFIG.strategies.fresh.minTxns, 225);
    // saved overrides below the new floors are clamped up on restart (e.g. the old loosened range / flush values)
    for (const [k, snap] of Object.entries(snaps)) for (const [p, v] of Object.entries(snap)) tuner.setPath(CONFIG.strategies[k], p, v);
    const s3 = store.freshState(); s3.test = state.test;
    s3.tuner.byStrategy = { range: { overrides: { bottomZonePct: 22.5, minRangeWidthPct: 2.5, minLiquidityUsd: 900000 } }, flush: { overrides: { minDropPct: 11, heavyVolumeMultiple: 1.75, minBuySellRatio5m: 1.15, minAboveLowPct: 0.75, minLiquidityUsd: 90000 } } };
    s3.tuner.overrides = { minLiquidityUsd: 40000, minVolume24hUsd: 75000, pullbackMinPct: 3, minM5Pct: 0.15, minBuySellRatio5m: 1.05, minVolume5mUsd: 200 };
    new Desk(s3);
    assert.deepEqual([CONFIG.strategies.range.bottomZonePct, CONFIG.strategies.range.minRangeWidthPct, CONFIG.strategies.range.minLiquidityUsd], [20, 3, 1000000]);
    assert.deepEqual(s3.tuner.byStrategy.range.overrides, { bottomZonePct: 20, minRangeWidthPct: 3, minLiquidityUsd: 1000000 });
    assert.deepEqual([CONFIG.strategies.flush.minDropPct, CONFIG.strategies.flush.heavyVolumeMultiple, CONFIG.strategies.flush.minBuySellRatio5m, CONFIG.strategies.flush.minAboveLowPct, CONFIG.strategies.flush.minLiquidityUsd], [12, 2, 1.2, 1, 80000]);
    assert.deepEqual([CONFIG.entry.minLiquidityUsd, CONFIG.entry.minVolume24hUsd, CONFIG.entry.pullbackMinPct, CONFIG.entry.minM5Pct, CONFIG.entry.minBuySellRatio5m, CONFIG.entry.minVolume5mUsd], [80000, 150000, 4, 0.3, 1.15, 400]);
  } finally {
    for (const [p, v] of Object.entries(snapEntry)) tuner.setPath(CONFIG.entry, p, v);
    for (const [k, snap] of Object.entries(snaps)) for (const [p, v] of Object.entries(snap)) tuner.setPath(CONFIG.strategies[k], p, v);
  }
});

test('fetch helper: a server that sends headers and then stalls the body times out instead of hanging the loop', async () => {
  http._resetForTests();
  const stall = async (url, init) => ({
    status: 200, ok: true,
    json: () => new Promise((resolve, reject) => { init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); }); })
  });
  const t0 = Date.now();
  const r = await http.fetchJson('https://stall.invalid/x', { fetchImpl: stall, timeoutMs: 50, retries: 0 });
  assert.equal(r.ok, false);
  assert.match(r.error, /timeout after 50 ms \(reading the body\)/);
  assert.ok(Date.now() - t0 < 2000);
});

test('QUOTE_FAILED with "No routes found" (liquidity pulled) books the rest at 0 SOL; other failures keep the last quote', async () => {
  await withDesk(async ({ desk, state }) => {
    const now = Date.now();
    const mk = (id, err) => ({ id, mint: id, symbol: id, strategy: 'fresh', openedAt: now - 5 * MIN, sizeSol: 0.05, tokensRaw: '100', lastQuoteSol: 0.049, partials: [], realisedSol: 0, quoteFailures: 6, lastQuoteError: err, entry: {} });
    const a = mk('RUG', 'HTTP 400: No routes found'); const b = mk('BLIP', 'timeout after 10000 ms');
    state.openTrades.push(a, b);
    desk.paperSell(a, { reason: 'QUOTE_FAILED', note: '6 sell quotes failed in a row – closing at last good quote' }, now);
    desk.paperSell(b, { reason: 'QUOTE_FAILED', note: '6 sell quotes failed in a row – closing at last good quote' }, now);
    const ca = state.closedTrades.find((t) => t.id === 'RUG'); const cb = state.closedTrades.find((t) => t.id === 'BLIP');
    assert.ok(Math.abs(ca.pnlSol - (-0.05 - 0.0002)) < 1e-12);
    assert.match(ca.exitNote, /no route/);
    assert.ok(Math.abs(cb.pnlSol - (0.049 - 0.0002 - 0.05)) < 1e-12);
  });
});

test('range: own hourly buckets give a 24h range without GeckoTerminal once they cover 20 h; GT range is merged when fresh', async () => {
  const { Desk } = require('../src/team');
  const state = store.freshState();
  const desk = new Desk(state);
  const now = Date.now(); const H = 60 * MIN; const mint = 'BigCoin1';
  for (let i = 10; i >= 0; i--) desk.noteOwnRange(mint, now - i * H, 1 + i * 0.01);
  assert.equal(desk.rangeFor(mint, now), null); // only ~10 h of own data, no GT range
  state.ranges[mint] = { at: now - 60 * MIN, high: 1.3, low: 0.95 };
  assert.deepEqual([desk.rangeFor(mint, now).high, desk.rangeFor(mint, now).low], [1.3, 0.95]);
  state.ranges[mint].at = now - 7 * H; // older than 6 h: not used
  assert.equal(desk.rangeFor(mint, now), null);
  const m2 = 'BigCoin2';
  for (let i = 23; i >= 0; i--) desk.noteOwnRange(m2, now - i * H, i > 10 ? 1.2 : 1 + i * 0.01);
  const r = desk.rangeFor(m2, now);
  assert.equal(r.source, 'own'); assert.equal(r.high, 1.2); assert.equal(r.low, 1.0);
});


// ---------- FRESH: LP locked / burned gate ----------
const LC = CONFIG.strategies.fresh.lpCheck;

function pumpSwapAccount(lpSupply) {
  const d = Buffer.alloc(301);
  d.fill(7, 107, 139); // lp mint bytes
  d.writeBigUInt64LE(BigInt(lpSupply), 203);
  return d.toString('base64');
}

test('LP helpers: PumpSwap pool parsing, burned share, RugCheck market match and the 90% rule', () => {
  const pp = S.parsePumpSwapPool(pumpSwapAccount('4193388282604'));
  assert.equal(pp.lpSupply, '4193388282604');
  assert.equal(pp.lpMint, S.encodeBase58(Buffer.alloc(32, 7)));
  assert.equal(S.burnedPct('4193388282604', '0'), 100);                    // pump.fun graduation: all LP burned
  assert.ok(S.burnedPct('9219002115196', '9219002115096') < 0.01);       // hand-made pool: nothing burned
  const rep = { lpMarkets: [{ pubkey: 'P1', marketType: 'pump_fun_amm', lpLockedPct: 100 }, { pubkey: 'P2', marketType: 'meteoraDlmm', lpLockedPct: 0 }] };
  assert.deepEqual(S.lpFromRugcheck(rep, 'P1'), { lockedPct: 100, source: 'rugcheck', poolType: 'pump_fun_amm' });
  assert.equal(S.lpFromRugcheck(rep, 'P3'), null);
  assert.equal(S.checkLpLock({ lockedPct: 90, source: 'x', poolType: 'y' }, LC).pass, true);
  assert.equal(S.checkLpLock({ lockedPct: 89.9, source: 'x', poolType: 'y' }, LC).kind, 'not_locked');
  assert.equal(S.checkLpLock({ unverified: 'no data' }, LC).kind, 'unverified');
  const R = require('../src/rules');
  const slim = R.slimRugcheckReport({ markets: [{ pubkey: 'P1', marketType: 'pump_fun_amm', lp: { lpLockedPct: 100, lpTotalSupply: 5 } }], topHolders: [] }, CONFIG.safety);
  assert.deepEqual(slim.lpMarkets, [{ pubkey: 'P1', marketType: 'pump_fun_amm', lpLockedPct: 100, lpTotalSupply: 5 }]);
});

test('LP gate in the desk: RugCheck LP not locked rejects the fresh buy, logs it and counts it; other strategies are not checked', async () => {
  await withDesk(async ({ desk, state, add }) => {
    add('FreshUnlocked'); add('FlushUnlocked');
    await desk.chiefConsider({ mint: 'FreshUnlocked', strategy: 'fresh', signal: sig('fresh ok') });
    assert.equal(state.openTrades.length, 0);
    assert.match(state.decisions[state.decisions.length - 1].reason, /SAFETY vetoed: LP check: only 0% of the LP is locked\/burned/);
    assert.ok(state.chat.some((m) => m.from === 'SAFETY' && /FRESH LP check rejected the buy/.test(m.text)));
    assert.equal(state.lpRejects.uniquePools, 1); assert.equal(state.lpRejects.notLocked, 1);
    await desk.chiefConsider({ mint: 'FlushUnlocked', strategy: 'flush', signal: sig('flush ok') });
    assert.equal(state.openTrades.length, 1); // flush has no LP rule
    const st = desk.status();
    assert.equal(st.strategies.fresh.lpCheck.total, 1);
    assert.equal(st.strategies.fresh.lpCheck.minLockedOrBurnedPct, 90);
  }, () => 0.996, { lpPct: () => 0 });
});

test('LP gate on-chain when RugCheck has no LP data: PumpSwap burned passes, PumpSwap unburned / unknown program / RPC failure are rejected', async () => {
  const run = async (rpc, expectOpen, expectRe) => {
    await withDesk(async ({ desk, state, add }) => {
      add('FreshChain1');
      state.market.FreshChain1.pairAddress = 'NotInRugcheck';
      await desk.chiefConsider({ mint: 'FreshChain1', strategy: 'fresh', signal: sig('fresh ok') });
      assert.equal(state.openTrades.length, expectOpen ? 1 : 0, JSON.stringify(state.decisions.slice(-1)));
      if (expectRe) assert.match(state.decisions[state.decisions.length - 1].reason, expectRe);
      if (expectOpen) assert.match(state.chat.filter((m) => m.from === 'SAFETY' && m.decision === 'approve').pop().text, /LP locked\/burned/);
    }, () => 0.996, { rpc });
  };
  const ok = (result) => ({ status: 200, ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result }) });
  const pumpRpc = (supply) => async (init) => {
    const b = JSON.parse(init.body);
    if (b.method === 'getAccountInfo') return ok({ value: { owner: LC.pumpSwapProgram, data: [pumpSwapAccount('4193388282604'), 'base64'] } });
    if (b.method === 'getTokenSupply') return ok({ value: { amount: supply, decimals: 9 } });
    return ok(null);
  };
  await run(pumpRpc('0'), true);
  await run(pumpRpc('4193388282504'), false, /only 0% of the LP/);
  await run(async () => ok({ value: { owner: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', data: ['', 'base64'] } }), false, /could not be verified .*not one we can check/);
  await run(async () => ok({ value: { owner: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', data: ['', 'base64'] } }), true);
  await run(async () => ({ status: 429, ok: false, json: async () => ({}) }), false, /could not be verified/);
});


test('manual unlock: clears only that strategy\'s pause once, logs it, never re-applies; expired unlocks are ignored', async () => {
  await withDesk(async ({ desk, state }) => {
    const now = Date.parse('2026-11-29T15:30:00Z');
    state.strategyRisk.fresh = { consecutiveLosses: 1, cooldownUntil: now + 3600e3, dayPnlSol: -0.13, day: '2026-11-29' };
    state.strategyRisk.flush = { consecutiveLosses: 0, cooldownUntil: now + 3600e3, dayPnlSol: 0, day: '2026-11-29' };
    const riskBefore = JSON.stringify(state.risk);
    const list = [{ id: 'u1', strategy: 'fresh', validUntil: '2026-11-29T17:10:57Z' }, { id: 'old', strategy: 'flush', validUntil: '2026-11-29T15:00:00Z' }];
    desk.applyManualUnlocks(now, list);
    assert.equal(state.strategyRisk.fresh.cooldownUntil, 0);
    assert.equal(state.strategyRisk.fresh.consecutiveLosses, 0);
    assert.equal(state.strategyRisk.fresh.dayPnlSol, -0.13);           // results stay
    assert.equal(state.strategyRisk.flush.cooldownUntil, now + 3600e3); // expired unlock ignored, other strategy untouched
    assert.equal(JSON.stringify(state.risk), riskBefore);               // shared limits untouched
    assert.equal(state.manualUnlocks.filter((u) => u.id === 'u1' || u.id === 'old').length, 1);
    assert.ok(state.chat.some((m) => /Manual unlock by the user: fresh/.test(m.text)));
    state.strategyRisk.fresh.cooldownUntil = now + 3600e3;               // a later real pause stays in force
    desk.applyManualUnlocks(now + 1000, list);
    assert.equal(state.strategyRisk.fresh.cooldownUntil, now + 3600e3);
    assert.equal(state.manualUnlocks.filter((u) => u.id === 'u1').length, 1);
  });
});


test('LP check counts and posts each pool once; reposts only when the outcome changes', async () => {
  await withDesk(async ({ desk, state, add }) => {
    add('FreshOnce');
    const posts = () => state.chat.filter((m) => m.from === 'SAFETY' && /FRESH LP check/.test(m.text)).length;
    for (let i = 0; i < 3; i++) { state.lastTradeAt = {}; state.cooldowns = {}; await desk.chiefConsider({ mint: 'FreshOnce', strategy: 'fresh', signal: sig('fresh ok') }); }
    assert.equal(state.openTrades.length, 0);
    assert.equal(posts(), 1);
    let st = desk.status().strategies.fresh.lpCheck;
    assert.equal(st.uniquePoolsRejected, 1); assert.equal(st.notLocked, 1); assert.equal(st.unverified, 0);
    assert.equal(st.rawRejectedChecks, 3); assert.equal(st.total, 1);
    // outcome changes: not locked -> unverified (reposted, still one unique pool)
    desk.recordLpOutcome('unverified', 'FRES', 'Pool-FreshOnce', 'LP lock/burn could not be verified (x)');
    desk.recordLpOutcome('unverified', 'FRES', 'Pool-FreshOnce', 'LP lock/burn could not be verified (x)');
    assert.equal(posts(), 2);
    st = desk.status().strategies.fresh.lpCheck;
    assert.equal(st.uniquePoolsRejected, 1); assert.equal(st.notLocked, 0); assert.equal(st.unverified, 1); assert.equal(st.rawRejectedChecks, 5);
    // later passes: posted once
    desk.recordLpOutcome('passed', 'FRES', 'Pool-FreshOnce', 'LP 100% locked/burned');
    desk.recordLpOutcome('passed', 'FRES', 'Pool-FreshOnce', 'LP 100% locked/burned');
    assert.equal(posts(), 3);
    st = desk.status().strategies.fresh.lpCheck;
    assert.equal(st.unverified, 0); assert.equal(st.laterPassed, 1); assert.equal(st.uniquePoolsRejected, 1);
    // a pool that only ever passed is not counted or posted
    desk.recordLpOutcome('passed', 'GOOD', 'Pool-Good', 'LP 100% locked/burned');
    assert.equal(posts(), 3);
  }, () => 0.996, { lpPct: () => 0 });
});

test('LP check: old per-scan counters migrate to the unique-pool shape', async () => {
  await withDesk(async ({ desk, state }) => {
    state.lpRejects = { total: 353, notLocked: 314, unverified: 39, last: [] };
    const st = desk.status().strategies.fresh.lpCheck;
    assert.equal(st.rawRejectedChecks, 353); assert.equal(st.uniquePoolsRejected, 0); assert.ok(st.uniqueSince);
  });
});

test('TUNER: tightens after 3 losing test trades, never loosens a losing or paused strategy', () => {
  const tuner = require('../src/tuner');
  const cfg = Object.assign({}, CONFIG.tuner, { neverTighten: false }); const now = Date.parse('2026-11-29T19:00:00Z'); const since = now - 6 * 3600e3; // decision logic still tightens; production pins it off via neverTighten
  const tr = (pct, h) => ({ openedAt: now - h * 3600e3, closedAt: now - h * 3600e3 + 60e3, pnlPct: pct });
  assert.equal(tuner.decideTuner({ openTrades: [], closedTrades: [tr(-100, 5), tr(-20, 5), tr(-42, 4.5)] }, now, cfg, since).action, 'tighten');
  const two = tuner.decideTuner({ openTrades: [], closedTrades: [tr(-0.8, 5), tr(-7.3, 4)] }, now, cfg, since);
  assert.equal(two.action, 'hold'); assert.match(two.reason, /losing after costs/);
  assert.equal(tuner.decideTuner({ openTrades: [], closedTrades: [] }, now, cfg, since, { paused: true }).action, 'hold');
  assert.equal(tuner.decideTuner({ openTrades: [], closedTrades: [] }, now, cfg, since).action, 'loosen');           // starved, not losing: loosen as before
  assert.equal(tuner.decideTuner({ openTrades: [], closedTrades: [tr(2, 5), tr(1, 4)] }, now, cfg, since).action, 'loosen');
});

test('TUNER: fresh tightening is judged only on trades in the current test window; older trades stay in stats and still block loosening', async () => {
  const cfg = Object.assign({}, CONFIG.tuner, { neverTighten: false }); const now = Date.parse('2026-12-06T20:00:00Z');
  assert.equal(cfg.judgeSince.fresh, 'testStart');
  const gate = Date.parse('2026-12-06T12:00:00Z');
  const tr = (pct, at) => ({ strategy: 'fresh', openedAt: at, closedAt: at + 60e3, pnlPct: pct, pnlSol: pct / 2000, symbol: 'X', mint: 'M' + at });
  const old = [tr(-20.5, gate - 70 * 60e3), tr(-100.4, gate - 54 * 60e3), tr(-100.4, gate - 40 * 60e3), tr(-42, gate - 30 * 60e3)];
  // pre-window rug losses alone no longer tighten, but they still block loosening
  const d = tuner.decideTuner({ openTrades: [], closedTrades: old }, now, cfg, 0, { tightenClosed: [] });
  assert.equal(d.action, 'hold'); assert.match(d.reason, /losing after costs/);
  // 3 losing post-window trades do tighten
  const post = [tr(-5, gate + 3600e3), tr(-4, gate + 7200e3), tr(-6, gate + 9000e3)];
  assert.equal(tuner.decideTuner({ openTrades: [], closedTrades: old.concat(post) }, now, cfg, 0, { tightenClosed: post }).action, 'tighten');
  await withDesk(async ({ desk, state }) => {
    state.test.startedAt = gate;
    state.closedTrades.push(...old, tr(-11.88, gate + 4 * 3600e3));
    const fk = CONFIG.tuner.strategyKnobs.fresh;
    const before = fk.map((k) => tuner.getPath(CONFIG.strategies.fresh, k.path));
    desk.runTuner(now);
    const rec = state.tuner.byStrategy.fresh;
    assert.ok(rec.lastAction === 'hold' || rec.lastAction === 'loosen', rec.lastReason);
    assert.equal(rec.judgedTrades, 1); assert.equal(rec.judgeSince, new Date(gate).toISOString());
    assert.deepEqual(fk.map((k) => tuner.getPath(CONFIG.strategies.fresh, k.path)), before, 'fresh knobs stay on the floor');
    assert.equal(desk.status().strategies.fresh.trades, 1, 'only trades after test.startedAt count in this window; older ones stay in history');
  });
});

test('TUNER: one-shot flush reset puts its knobs back on the written rules; flush tightening is judged only on cycle-2 trades', async () => {
  const cfg = CONFIG.tuner;
  assert.equal(cfg.judgeSince.flush, 'testStart');
  assert.ok(CONFIG.tunerResets.some((u) => u.strategy === 'flush'));
  const fk = cfg.strategyKnobs.flush;
  await withDesk(async ({ desk, state }) => {
    // simulate a saved state where the TUNER had pushed flush to its ceilings
    const ceil = {}; for (const kb of fk) ceil[kb.path] = kb.max;
    state.tuner.byStrategy.flush = { overrides: Object.assign({}, ceil), lastRunAt: null, lastAction: 'tighten' };
    state.tunerResets = [];
    const riskBefore = JSON.stringify([CONFIG.risk, CONFIG.cost, CONFIG.safety, CONFIG.strategies.flush.sizeSol, CONFIG.strategies.flush.maxRoundTripPct]);
    desk.applyTunerResets(Date.now());
    assert.deepEqual(state.tuner.byStrategy.flush.overrides, {});
    for (const kb of fk) assert.equal(tuner.getPath(CONFIG.strategies.flush, kb.path), kb.min, kb.path);
    assert.equal(CONFIG.strategies.flush.minDropPct, 12); assert.equal(CONFIG.strategies.flush.maxAboveLowPct, 3);
    assert.equal(JSON.stringify([CONFIG.risk, CONFIG.cost, CONFIG.safety, CONFIG.strategies.flush.sizeSol, CONFIG.strategies.flush.maxRoundTripPct]), riskBefore);
    assert.equal(state.tunerResets.length, 1); assert.deepEqual(state.tunerResets[0].before, ceil);
    // never re-applied: a later real tighten stays
    state.tuner.byStrategy.flush.overrides = { minDropPct: 13 };
    desk.applyTunerResets(Date.now());
    assert.deepEqual(state.tuner.byStrategy.flush.overrides, { minDropPct: 13 });
    assert.equal(state.tunerResets.length, 1);
    // tightening judged only on trades after the cycle-2 deploy: 2 old losers + 1 new winner -> hold, knobs unchanged
    const gate = Date.parse('2026-12-06T12:00:00Z'); const now = gate + 14 * 3600e3;
    const tr = (pct, at) => ({ strategy: 'flush', openedAt: at, closedAt: at + 60e3, pnlPct: pct, pnlSol: pct / 1000, symbol: 'X', mint: 'F' + at });
    state.test.startedAt = gate; state.test.strategies = ['flush', 'fresh', 'breakout'];
    state.tuner.byStrategy.flush.overrides = {}; for (const kb of fk) tuner.setPath(CONFIG.strategies.flush, kb.path, kb.min);
    state.closedTrades.push(tr(-0.83, gate - 5.5 * 3600e3), tr(-7.31, gate - 1.8 * 3600e3), tr(4.58, gate + 4.6 * 3600e3));
    desk.runTuner(now);
    const rec = state.tuner.byStrategy.flush;
    assert.ok(rec.lastAction === 'hold' || rec.lastAction === 'loosen', rec.lastReason); assert.equal(rec.judgedTrades, 1);
    for (const kb of fk) assert.equal(tuner.getPath(CONFIG.strategies.flush, kb.path), kb.min, kb.path);
  });
});

test('gate memory: structural safety failures and LP-not-locked pools are skipped for a while; other vetoes are not', async () => {
  await withDesk(async ({ desk, state, add }) => {
    const now = Date.now();
    add('BigCoin'); add('FreshPool'); add('FreshUnv'); add('Costly');
    desk.rememberGateFail('BigCoin', 'range', 'top10 46.72% raw, 44.08% without pools (> 35%)', now);
    desk.rememberGateFail('FreshPool', 'fresh', 'LP check: only 0% of the LP is locked/burned (< 90%, PumpSwap, solana-rpc)', now);
    desk.rememberGateFail('FreshUnv', 'fresh', 'LP check: LP lock/burn could not be verified (x)', now);
    desk.rememberGateFail('Costly', 'flush', 'round trip costs 1.2% (> 0.8%)', now);
    assert.equal(state.gateMemory.BigCoin.scope, 'established');
    assert.ok(Math.abs(state.gateMemory.BigCoin.until - (now + 360 * 60e3)) < 5);
    assert.equal(state.gateMemory.FreshPool.scope, 'fresh'); assert.equal(state.gateMemory.FreshPool.pool, 'Pool-FreshPool');
    assert.ok(Math.abs(state.gateMemory.FreshPool.until - (now + 30 * 60e3)) < 5);
    assert.equal(state.gateMemory.FreshUnv, undefined);
    assert.equal(state.gateMemory.Costly, undefined);
    // the LP veto inside the desk records the pool in gate memory
    add('FreshLp');
    await desk.chiefConsider({ mint: 'FreshLp', strategy: 'fresh', signal: sig('fresh ok') });
    assert.equal(state.gateMemory.FreshLp.scope, 'fresh');
  }, () => 0.996, { lpPct: () => 0 });
});


test('FLUSH cycle 2: max 3% off the low, last 5 min must be up, profit lock arms at +2.5% and sells at <= +1% (was +1.5% earlier on 4 Dec)', () => {
  const fc = CONFIG.strategies.flush; const now = Date.parse('2026-11-29T19:00:00Z');
  assert.equal(fc.maxAboveLowPct, 3); assert.equal(fc.minAboveLowPct, 1); assert.equal(fc.requireM5Up, true);
  const base = { liquidityUsd: 500000, pairCreatedAt: now - 10 * 86400000, h1: -15, volume1h: 100000, volume24h: 600000, buys5m: 30, sells5m: 20 };
  const hist = []; for (let i = 60; i >= 1; i--) hist.push([now - i * 60e3, i > 30 ? 1.0 : 0.85]);
  const at = (p, m5) => S.checkFlush(Object.assign({}, base, { priceNative: p, m5 }), hist, fc, now);
  assert.equal(at(0.87, 0.4).pass, true, at(0.87, 0.4).reason);               // +2.35% off the low, m5 up
  assert.match(at(0.88, 0.4).reason, /> 3%: rebound already happened/);        // +3.5% off the low
  assert.match(at(0.87, 0).reason, /last 5 min 0% \(needs > 0\)/);
  assert.match(at(0.87, null).reason, /last 5 min missing/);
  const t = { openedAt: now - 10 * 60e3, peakPnlPct: 2.6 };
  assert.equal(S.decideExitFlush(t, 0.5, fc, now, 6).reason, 'PROFIT_LOCK');
  assert.equal(S.decideExitFlush(t, 1.0, fc, now, 6).reason, 'PROFIT_LOCK');
  assert.equal(S.decideExitFlush(t, 1.1, fc, now, 6).exit, false);
  assert.equal(S.decideExitFlush({ openedAt: now - 10 * 60e3, peakPnlPct: 2.4 }, 0.2, fc, now, 6).exit, false); // never armed
  assert.equal(S.decideExitFlush(t, 5.1, fc, now, 6).reason, 'TAKE_PROFIT');
  assert.equal(S.decideExitFlush(t, -4.2, fc, now, 6).reason, 'PROFIT_LOCK'); // armed lock fires before the stop (both sell)
  assert.equal(S.decideExitFlush({ openedAt: now - 10 * 60e3, peakPnlPct: 1 }, -4.2, fc, now, 6).reason, 'STOP_LOSS');
});

test('FRESH cycle 2: canonical PumpSwap pool PDA, quote pinning check, GT parsing of pump mints on either side', () => {
  const { SOL_MINT } = require('../src/config');
  const fc = CONFIG.strategies.fresh;
  // verified on-chain on 2026-11-29: pump.fun graduates and their burned-LP PumpSwap pools
  assert.deepEqual(S.canonicalPumpSwapPool('6wypr7QfYzmN3aQ7JnCXLgBWCQZDJ2uGGHuw3Kq7pump', fc.canonicalPool, fc.lpCheck, SOL_MINT),
    { pool: '8GhU9seoX3SkwthDMDz9gLnR8tasbsZjfYcMfXZtyUyL', creator: 'fUS44JXS1me1wiYswbTw9cUDdQFB5vdvavBb7eVy1cW' });
  assert.equal(S.canonicalPumpSwapPool('ChMSoitxHt2cYCqqJzQ3S5ZzFmNVtkZ4HW5qqDRupump', fc.canonicalPool, fc.lpCheck, SOL_MINT).pool, 'FZsPseBWGkQemi36frSk6iyQKS56sqfK8jDdsb9yxAZ2');
  assert.equal(S.canonicalPumpSwapPool('2zRLQeZ5VzvAPGHWVqgy1zXHs7JYCRh6XW7opF1ydDDu', fc.canonicalPool, fc.lpCheck, SOL_MINT), null); // not a pump mint
  assert.equal(S.quoteOnlyVia({ routePlan: [{ swapInfo: { ammKey: 'P' } }] }, 'P'), true);
  assert.equal(S.quoteOnlyVia({ routePlan: [{ swapInfo: { ammKey: 'P' } }, { swapInfo: { ammKey: 'Q' } }] }, 'P'), false);
  assert.equal(S.quoteOnlyVia({}, 'P'), false);
  assert.ok((fc.freshDsLists || []).every((x) => x.url.includes('dexscreener.com')));
  assert.ok((fc.freshDsLists || []).some((x) => /token-boosts\/latest/.test(x.url)));
  assert.ok((fc.freshDsLists || []).some((x) => /token-profiles\/latest/.test(x.url)));
  assert.deepEqual(fc.freshSearch, ['pump']);
  assert.equal(fc.freshUrls, undefined);
  const now = Date.parse('2026-11-29T19:00:00Z');
  const gt = (base, quote, ageMin) => ({ attributes: { address: 'GTPOOL', name: 'SOL / ABC', pool_created_at: new Date(now - ageMin * 60e3).toISOString(), reserve_in_usd: '5000' },
    relationships: { base_token: { data: { id: 'solana_' + base } }, quote_token: { data: { id: 'solana_' + quote } }, dex: { data: { id: 'pumpswap' } } } });
  const g = S.freshMintFromGtPool(gt(SOL_MINT, 'Xpump', 10), now, fc, SOL_MINT);
  assert.equal(g.mint, 'Xpump'); assert.equal(g.symbol, 'ABC');
  assert.equal(S.freshMintFromGtPool(gt('Xpump', SOL_MINT, 75), now, fc, SOL_MINT), null); // older than 60 min
});

test('FRESH cycle 2: DexScreener discovery adds only verified canonical graduates; market data, LP check and buy quotes are pinned to that pool', async () => {
  const { SOL_MINT } = require('../src/config');
  const fc = CONFIG.strategies.fresh;
  const MINT = '6wypr7QfYzmN3aQ7JnCXLgBWCQZDJ2uGGHuw3Kq7pump'; const POOL = '8GhU9seoX3SkwthDMDz9gLnR8tasbsZjfYcMfXZtyUyL';
  const { decodeBase58 } = require('../src/oncurve');
  const acct = (() => { const d = Buffer.alloc(301); Buffer.from(decodeBase58(MINT)).copy(d, 43); Buffer.from(decodeBase58(SOL_MINT)).copy(d, 75); d.fill(7, 107, 139); d.writeBigUInt64LE(4193388282604n, 203); return d.toString('base64'); })();
  const now = Date.now();
  const dsPairs = [
    { chainId: 'solana', pairAddress: 'SIDEPOOL', dexId: 'meteora', pairCreatedAt: now - 8 * 60e3, liquidity: { usd: 40000 },
      baseToken: { address: MINT, symbol: 'KB' }, quoteToken: { address: SOL_MINT, symbol: 'SOL' } },
    { chainId: 'solana', pairAddress: 'HANDPOOL', dexId: 'pumpswap', pairCreatedAt: now - 8 * 60e3, liquidity: { usd: 40000 },
      baseToken: { address: 'HandMadeMint111', symbol: 'HM' }, quoteToken: { address: SOL_MINT, symbol: 'SOL' } }
  ];
  const quotes = [];
  const rpc = async (init) => {
    const b = JSON.parse(init.body);
    const ok = (result) => ({ status: 200, ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result }) });
    if (b.method === 'getAccountInfo') return ok(b.params[0] === POOL ? { value: { owner: fc.lpCheck.pumpSwapProgram, data: [acct, 'base64'] } } : { value: null });
    if (b.method === 'getTokenSupply') return ok({ value: { amount: '0', decimals: 6 } });
    return ok(null);
  };
  const f = async (url, init) => {
    const u = String(url);
    if (u.includes('geckoterminal')) return { status: 599, ok: false, json: async () => ({ error: 'GT must not be called' }) };
    if (u.includes('token-profiles') || u.includes('token-boosts') || u.includes('latest/dex/search')) {
      return { status: 200, ok: true, json: async () => u.includes('search') ? { pairs: dsPairs } : dsPairs };
    }
    if (u.includes('mainnet-beta')) return rpc(init);
    if (u.includes('dexscreener.com/tokens')) return { status: 200, ok: true, json: async () => [
      { pairAddress: 'SIDEPOOL', dexId: 'meteora', baseToken: { address: MINT, symbol: 'KB' }, quoteToken: { address: SOL_MINT }, priceNative: '1', liquidity: { usd: 900000 }, pairCreatedAt: now - 8 * 60e3, txns: { h1: { buys: 500, sells: 100 } } }] };
    if (u.includes('dex/pairs/solana')) return { status: 200, ok: true, json: async () => ({ pairs: [
      { pairAddress: POOL, dexId: 'pumpswap', baseToken: { address: MINT, symbol: 'KB' }, quoteToken: { address: SOL_MINT }, priceNative: '0.000001', liquidity: { usd: 100000 }, pairCreatedAt: now - 20 * 60e3, txns: { h1: { buys: 300, sells: 100 } } }] }) };
    if (u.includes('rugcheck')) return { status: 200, ok: true, json: async () => ({ mintAuthority: null, freezeAuthority: null, rugged: false, topHolders: Array.from({ length: 10 }, () => ({ pct: 2 })), markets: [] }) };
    if (u.includes('lite-api.jup.ag')) {
      quotes.push(u);
      return { status: 200, ok: true, json: async () => ({ outAmount: u.includes('inputMint=So111') ? '1000000' : '49000000', priceImpactPct: '0.001', routePlan: [{ swapInfo: { ammKey: POOL, label: 'Pump.fun Amm' } }] }) };
    }
    return { status: 404, ok: false, json: async () => ({}) };
  };
  http._resetForTests(); CONFIG.cost.reQuoteDelayMs = 0;
  const { Desk } = require('../src/team');
  const real = globalThis.fetch; globalThis.fetch = f;
  const prevFresh = CONFIG.strategies.fresh.enabled;
  CONFIG.strategies.fresh.enabled = true; // this test books a paper buy
  const st = store.freshState();
  const desk = new Desk(st);
  try {
    await desk.runFreshDiscovery(now);
    assert.deepEqual(Object.keys(st.freshWatch), [MINT]);                       // hand-made non-pump coin skipped
    assert.equal(st.freshWatch[MINT].pool, POOL); assert.equal(st.freshWatch[MINT].pinned, true);
    assert.equal(st.freshWatch[MINT].listedVia, 'meteora side pool');
    assert.equal(st.freshScout.notPump, 0);                                      // 6 Dec 2026: non-pump mints are now tried (verified on-chain) ...
    assert.equal(st.freshScout.notGraduate, 1);                                  // ... and the hand-made pool has no PumpSwap account -> rejected
    assert.equal(st.lpCache[POOL].info.lockedPct, 100);
    desk.scanForEntries = async () => {}; desk.backfillHistory = async () => {}; desk.fetchRanges = async () => 0;
    await desk.runMarket();
    assert.equal(st.market[MINT].pairAddress, POOL);                             // not the deeper Meteora side pool
    assert.equal(st.market[MINT].liquidityUsd, 100000);
    assert.equal(st.freshWatch[MINT].poolCreatedAt, now - 20 * 60e3);           // age from the canonical pool
    const sig = { pass: true, stage: 'signal', reason: 'fresh ok', numbers: {} };
    const shell = { pass: true, reason: 'ok', numbers: {} };
    await desk.chiefConsider({ mint: MINT, strategy: 'fresh', signal: sig, universe: shell, trend: shell, pullback: shell, bounce: shell });
    assert.ok(quotes.length >= 2 && quotes.every((q) => q.includes('dexes=Pump.fun%20Amm')), quotes.join('\n'));
    const safetyMsg = st.chat.filter((m) => m.from === 'SAFETY' && /LP/.test(m.text)).pop();
    assert.ok(safetyMsg && /100% of the LP|LP 100|locked\/burned/.test(safetyMsg.text), safetyMsg && safetyMsg.text);
  } finally { CONFIG.strategies.fresh.enabled = prevFresh; globalThis.fetch = real; http._resetForTests(); }
});

test('RANGE is switched off: no new paper buys, open trades would still be marked; status shows disabled', async () => {
  assert.equal(CONFIG.strategies.range.enabled, false);
  await withDesk(async ({ desk, state, add }) => {
    add('RangeOff1');
    await desk.chiefConsider({ mint: 'RangeOff1', strategy: 'range', signal: sig('range ok') });
    assert.equal(state.openTrades.length, 0);
    assert.match(state.decisions[state.decisions.length - 1].reason, /switched off/);
    const st = desk.status();
    assert.equal(st.strategies.range.enabled, false);
    assert.equal(st.strategies.range.buying.reason, 'disabled');
  });
});

test('FRESH audit: RugCheck fields are logged; vetoes (including serial creator) are on and they block', async () => {
  const R = require('../src/rules');
  assert.equal(CONFIG.strategies.fresh.rugcheckVetoes.enforce, true);
  const dirty = (mint, base) => Object.assign({}, base, {
    creator: 'Creator11111111111111111111111111111111111',
    creatorBalance: 600, token: { supply: 10000 },
    graphInsidersDetected: 4,
    insiderNetworks: [{ id: 'n1', size: 6, type: 'trade', activeAccounts: 3 }],
    risks: [{ name: 'Bundle', level: 'danger', value: '' }, { name: 'Mutable metadata', level: 'warn', value: '' }],
    tokenMeta: { mutable: true },
    creatorTokens: [{ mint: 'Old1', createdAt: '2026-11-29T00:00:00Z' }, { mint: 'Old2', createdAt: '2026-11-28T00:00:00Z' }]
  });
  const audit = R.extractFreshAudit(dirty('M', {}), { buys1h: 200, sells1h: 50, buyers1h: 5, volume1h: 8000 });
  assert.equal(audit.graphInsidersDetected, 4);
  assert.equal(audit.insiderNetworks.count, 1);
  assert.deepEqual(audit.insiderNetworks.sizes, [6]);
  assert.equal(audit.mutableMetadata, true);
  assert.equal(audit.creatorHoldPct, 6);
  assert.equal(audit.fakeVolume.txnsPerBuyer, 50); // 250 tx / 5 buyers
  assert.ok(audit.wouldVeto.includes('insiders detected'));
  assert.ok(audit.wouldVeto.some((x) => /danger/.test(x)));
  assert.ok(audit.wouldVeto.includes('mutable metadata'));
  assert.ok(audit.wouldVeto.some((x) => /creator holds/.test(x)));
  assert.ok(/would veto:/.test(audit.wouldVetoText));
  assert.equal(R.freshRugVetoesActive(CONFIG.strategies.fresh, Date.parse('2026-12-01T12:00:00Z')), true);
  const prevEnf = CONFIG.strategies.fresh.rugcheckVetoes.enforce;
  CONFIG.strategies.fresh.rugcheckVetoes.enforce = false;
  try {
    assert.equal(R.freshRugVetoesActive(CONFIG.strategies.fresh, Date.parse('2026-12-01T21:29:00Z')), false);
    assert.equal(R.freshRugVetoesActive(CONFIG.strategies.fresh, Date.parse('2026-12-01T21:30:00Z')), true);
  } finally { CONFIG.strategies.fresh.rugcheckVetoes.enforce = prevEnf; }
  assert.equal(R.checkFreshRugVetoes(audit, CONFIG.strategies.fresh.rugcheckVetoes).pass, false);

  // Serial creator alone (like PEGE: 13 launches in 7d, otherwise clean) is a veto
  const serialOnly = (mint, base) => Object.assign({}, base, {
    creator: 'Creator22222222222222222222222222222222222',
    graphInsidersDetected: 0, insiderNetworks: [], risks: [], tokenMeta: { mutable: false },
    creatorTokens: Array.from({ length: 13 }, (_, i) => ({ mint: 'Old' + i, createdAt: new Date(Date.now() - 2 * 864e5).toISOString() })) // relative, so the 7-day window never ages out
  });
  const pegeLike = R.extractFreshAudit(serialOnly('P', {}), { buys1h: 200, sells1h: 50, buyers1h: 80 });
  assert.ok(pegeLike.wouldVeto.some((x) => /serial creator 13 launches in 7d/.test(x)));
  assert.equal(R.checkFreshRugVetoes(pegeLike, CONFIG.strategies.fresh.rugcheckVetoes).pass, false);
  assert.match(R.checkFreshRugVetoes(pegeLike, CONFIG.strategies.fresh.rugcheckVetoes).reason, /serial creator 13/);

  await withDesk(async ({ desk, state, add }) => {
    add('FreshAudit2');
    await desk.chiefConsider({ mint: 'FreshAudit2', strategy: 'fresh', signal: sig('fresh ok') });
    assert.equal(state.openTrades.length, 0, JSON.stringify(state.decisions.slice(-1)));
    assert.match(state.decisions[state.decisions.length - 1].reason, /fresh rug checks/);
    assert.match(state.chat.map((m) => m.text).join('\n'), /FRESH audit FreshA|FRESH audit Fres/);
    assert.equal(desk.status().freshAudit.active, true);
  }, () => 0.996, { rugcheck: dirty });

  await withDesk(async ({ desk, state, add }) => {
    add('FreshSerial');
    await desk.chiefConsider({ mint: 'FreshSerial', strategy: 'fresh', signal: sig('fresh ok') });
    assert.equal(state.openTrades.length, 0, JSON.stringify(state.decisions.slice(-1)));
    assert.match(state.decisions[state.decisions.length - 1].reason, /serial creator/);
  }, () => 0.996, { rugcheck: serialOnly });

  // Log-only mode still records the audit and does not block when enforce is off and now < enforceAfter
  const vc = CONFIG.strategies.fresh.rugcheckVetoes;
  const prevAfter = vc.enforceAfter;
  vc.enforce = false;
  vc.enforceAfter = '2099-01-01T00:00:00Z';
  try {
    await withDesk(async ({ desk, state, add }) => {
      add('FreshAudit1');
      await desk.chiefConsider({ mint: 'FreshAudit1', strategy: 'fresh', signal: sig('fresh ok') });
      assert.equal(state.openTrades.length, 1, 'log-only mode must not block the buy: ' + JSON.stringify(state.decisions.slice(-1)));
      assert.equal(state.freshAudit.length, 1);
      assert.match(state.chat.map((m) => m.text).join('\n'), /would veto:/);
      assert.equal(desk.status().freshAudit.active, false);
      assert.equal(desk.freshAuditStatus().entries[0].graphInsidersDetected, 4);
    }, () => 0.996, { rugcheck: dirty });
  } finally {
    vc.enforce = true;
    vc.enforceAfter = prevAfter;
  }
});

test('when FRESH is switched off: no new paper buys; status shows disabled; open trades would still be marked', async () => {
  assert.equal(CONFIG.strategies.fresh.enabled, true);
  await withDesk(async ({ desk, state, add }) => {
    add('FreshPaused1');
    await desk.chiefConsider({ mint: 'FreshPaused1', strategy: 'fresh', signal: sig('fresh ok') });
    assert.equal(state.openTrades.length, 0);
    assert.match(state.decisions[state.decisions.length - 1].reason, /switched off/);
    const st = desk.status();
    assert.equal(st.strategies.fresh.enabled, false);
    assert.equal(st.strategies.fresh.buying.reason, 'disabled');
  }, () => 0.996, { freshOff: true });
});

test('a -100% or no-route rug exit permanently bans that mint and bans the ticker for 30 days', async () => {
  const R = require('../src/rules');
  assert.equal(CONFIG.entry.rugBanMinLossPct, -90);
  assert.equal(CONFIG.entry.rugBanSymbolDays, 30);
  const now = NOW;
  const state = { rugBans: { mints: {}, symbols: {} }, coinMemory: {} };
  const rug = { mint: 'FbsQM3qi1', symbol: 'QI', pnlPct: -100.33, exitReason: 'STOP_LOSS', exitNote: 'P&L -100.33% <= -10%' };
  assert.equal(R.isRugExit(rug, CONFIG.entry), true);
  assert.equal(R.isRugExit({ mint: 'Inu', symbol: 'inu', pnlPct: -11.88, exitReason: 'STOP_LOSS' }, CONFIG.entry), false);
  assert.equal(R.isRugExit({ mint: 'RUN', symbol: 'RUNNER', pnlPct: -42.3, exitReason: 'QUOTE_FAILED', exitNote: 'Jupiter finds no route (liquidity gone): the rest is booked at 0 SOL' }, CONFIG.entry), true);
  assert.equal(R.recordRugBan(state, rug, now, CONFIG.entry), true);
  assert.ok(state.rugBans.mints['FbsQM3qi1']);
  assert.ok(state.rugBans.symbols.QI);
  assert.match(R.checkHygiene('FbsQM3qi1', state.coinMemory, [], CONFIG.entry, now, { symbol: 'QI', rugBans: state.rugBans }).reason, /mint banned after a -100%\/rug exit/);
  // New mint, same ticker, 2 hours later (this is how the second QI was bought)
  const twoH = now + 2 * 60 * MIN;
  assert.match(R.checkHygiene('GrhkFJqi2', {}, [], CONFIG.entry, twoH, { symbol: 'QI', rugBans: state.rugBans }).reason, /ticker QI banned after a -100%\/rug exit/);
  // After 30 days the ticker is free; the rugged mint stays banned
  const later = now + 31 * 24 * 60 * MIN;
  assert.equal(R.checkHygiene('GrhkFJqi2', {}, [], CONFIG.entry, later, { symbol: 'QI', rugBans: state.rugBans }).pass, true);
  assert.equal(R.checkHygiene('FbsQM3qi1', state.coinMemory, [], CONFIG.entry, later, { symbol: 'QI', rugBans: state.rugBans }).pass, false);

  // Desk seeds bans from earlier closed trades on restart, and will not re-buy the ticker
  const { Desk } = require('../src/team');
  await withDesk(async ({ desk, state, add }) => {
    state.closedTrades.push({ mint: 'FbsQM3qi1', symbol: 'QI', pnlPct: -100.33, exitReason: 'STOP_LOSS', exitNote: 'P&L -100.33% <= -10%', closedAt: now, strategy: 'fresh' });
    const d2 = new Desk(state);
    assert.ok(state.rugBans.mints['FbsQM3qi1']);
    add('GrhkFJqi2', { symbol: 'QI' });
    await d2.chiefConsider({ mint: 'GrhkFJqi2', strategy: 'fresh', signal: sig('fresh ok') });
    assert.equal(state.openTrades.length, 0, JSON.stringify(state.decisions.slice(-1)));
    assert.match(state.decisions[state.decisions.length - 1].reason, /ticker QI banned|mint banned|rug exit/);
  });
});

test('while FRESH is paused, coins that pass the entry rules still get would-veto and fake-volume audit lines, and no paper buy', async () => {
  assert.equal(CONFIG.strategies.fresh.enabled, true);
  const R = require('../src/rules');
  const dirty = (mint, base) => Object.assign({}, base, {
    creator: 'Creator11111111111111111111111111111111111',
    creatorBalance: 600, token: { supply: 10000 },
    graphInsidersDetected: 4,
    insiderNetworks: [{ id: 'n1', size: 6, type: 'trade', activeAccounts: 3 }],
    risks: [{ name: 'Bundle', level: 'danger', value: '' }],
    tokenMeta: { mutable: true }
  });
  await withDesk(async ({ desk, state, add }) => {
    const now = Date.now();
    const mint = 'FreshPausedAudit1111111111111111111111111';
    add(mint, { symbol: 'FPA', pairCreatedAt: now - 20 * MIN, liquidityUsd: 100000, buys1h: 200, sells1h: 50, buyers1h: 5, pairAddress: 'Pool-' + mint });
    delete state.watchlist[mint]; // established watch list would hide it from the FRESH scan
    state.market[mint].symbol = 'FPA';
    state.market[mint].pairCreatedAt = now - 20 * MIN;
    state.market[mint].buys1h = 200; state.market[mint].sells1h = 50; state.market[mint].buyers1h = 5;
    state.freshWatch[mint] = { mint, pool: 'Pool-' + mint, pinned: true, symbol: 'FPA', poolCreatedAt: now - 20 * MIN };
    await desk.scanForEntries();
    assert.equal(state.openTrades.length, 0);
    assert.ok(state.freshAudit.length >= 1, 'expected a paused audit entry, got ' + state.freshAudit.length);
    const chat = state.chat.map((m) => m.text).join('\n');
    assert.match(chat, /FRESH audit FPA/);
    assert.match(chat, /would veto:/);
    assert.match(chat, /buying paused/);
    assert.match(chat, /fake-volume hint|fakeVol=50/);
    assert.equal(desk.status().strategies.fresh.buying.reason, 'disabled');
    assert.equal(desk.status().freshAudit.count, state.freshAudit.length);
    assert.equal(state.freshAudit[0].paused, true);
  }, () => 0.996, { freshOff: true, rugcheck: dirty });
});

test('sell quotes run every 10 s once a trade is at or past +2.5% or the lock is armed; others stay on 15 s', async () => {
  assert.equal(CONFIG.schedule.markEveryMs, 10 * 1000);
  assert.equal(CONFIG.schedule.markSlowEveryMs, 15 * 1000);
  assert.equal(CONFIG.schedule.fastMarkMinPct, 2.5);
  assert.equal(CONFIG.exits.lockArmPct, 2.5);
  assert.equal(CONFIG.exits.lockFloorPct, 0.5); // pullback floor unchanged
  await withDesk(async ({ desk, state, seen }) => {
    const now = Date.now();
    const mk = (id, strat, extra) => ({
      id, mint: id, symbol: id, strategy: strat, openedAt: now - 60e3, sizeSol: 0.1,
      tokensRaw: '5000000000', tokensLeftRaw: '5000000000', lastQuoteSol: 0.1, lastQuoteAt: now - 5000, lastMarkQuoteAt: now - 5000,
      partials: [], realisedSol: 0, entry: {}, quoteFailures: 0, ...extra
    });
    state.openTrades.push(mk('SlowFlush', 'flush', { pnlPct: 1.2, peakPnlPct: 1.2 }));
    state.openTrades.push(mk('FastFlush', 'flush', { pnlPct: 2.6, peakPnlPct: 2.6 }));
    state.openTrades.push(mk('ArmedFlush', 'flush', { pnlPct: 1.8, peakPnlPct: 3.0 }));
    state.openTrades.push(mk('FastPull', 'pullback', { pnlPct: 2.5, peakPnlPct: 2.5 }));
    assert.equal(desk.needsFastMark(state.openTrades[0]), false);
    assert.equal(desk.needsFastMark(state.openTrades[1]), true);
    assert.equal(desk.needsFastMark(state.openTrades[2]), true);
    assert.equal(desk.needsFastMark(state.openTrades[3]), true);
    const before = seen.length;
    await desk.runMark();
    const quotes = seen.slice(before).filter((u) => u.includes('lite-api.jup.ag') && !u.includes('inputMint=So111'));
    const quoted = quotes.join('\n');
    assert.match(quoted, /FastFlush/);
    assert.match(quoted, /ArmedFlush/);
    assert.match(quoted, /FastPull/);
    assert.ok(!/SlowFlush/.test(quoted), quoted);
  });
});
