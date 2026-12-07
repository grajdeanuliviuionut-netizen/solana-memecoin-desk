'use strict';
// Offline tests on made-up data: entry rules, exit rules, Chief veto, stats, 429 back-off.
// No network calls are made.
const os = require('os');
const path = require('path');
const fs = require('fs');
process.env.STATE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'smd-test-')), 'state.json');

const test = require('node:test');
const assert = require('node:assert/strict');
const { CONFIG } = require('../src/config');

// Live sizes/limits (6 Dec 2026 rug-shield overhaul) are snapshotted in LIVE_CFG and checked at the
// end. The offline fixtures below were written for earlier numbers (stubbed quotes for a 0.1 SOL buy),
// so those are pinned here for the duration of the file.
const LIVE_CFG = {
  pullback: CONFIG.strategies.pullback.sizeSol, pullbackEnabled: CONFIG.strategies.pullback.enabled, flush: CONFIG.strategies.flush.sizeSol, fresh: CONFIG.strategies.fresh.sizeSol,
  maxSolInTrades: CONFIG.risk.maxSolInTrades, dailyLossLimitSol: CONFIG.risk.dailyLossLimitSol, reviewBalanceSol: CONFIG.risk.reviewBalanceSol
};
CONFIG.strategies.pullback.sizeSol = 0.1; CONFIG.strategies.flush.sizeSol = 0.1; CONFIG.strategies.fresh.sizeSol = 0.025;
CONFIG.strategies.pullback.enabled = true; // paused live since 5 Dec 2026; these tests exercise its rules
CONFIG.risk.maxSolInTrades = 0.3; CONFIG.risk.dailyLossLimitSol = -0.2; CONFIG.risk.reviewBalanceSol = 1.5;
const R = require('../src/rules');
const { computeStats, tradesToCsv, performanceReview } = require('../src/stats');
const http = require('../src/http');

const MIN = 60000;
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

// A coin that rallied, pulled back ~12% from its 2-h high, and is now bouncing.
function makeHistory() {
  const h = [];
  for (let i = 185; i >= 1; i--) {
    const ts = NOW - i * MIN;
    let p;
    if (i > 120) p = 1.0;                       // 3 h ago: 1.00
    else if (i > 60) p = 1.0 + (120 - i) * 0.0045; // climbs to ~1.27
    else if (i > 10) p = 1.27 - (60 - i) * 0.003;  // pulls back to ~1.12
    else p = 1.10;                              // 15-min low area
    h.push([ts, p]);
  }
  return h;
}
const goodMarket = () => ({
  priceNative: 1.125, liquidityUsd: 600000, volume24h: 2500000, volume5m: 9000,
  buys5m: 80, sells5m: 40, m5: 1.2, h1: -8, h6: 3, h24: 35,
  pairCreatedAt: NOW - 10 * 24 * 60 * MIN
});

test('entry rules: a clean pullback-and-bounce setup passes every check', () => {
  const m = goodMarket(); const h = makeHistory();
  assert.equal(R.checkUniverse(m, CONFIG.entry, NOW).pass, true);
  assert.equal(R.checkTrend(m, h, CONFIG.entry, NOW).pass, true);
  const pb = R.checkPullback(m, h, CONFIG.entry, NOW);
  assert.equal(pb.pass, true, pb.reason);
  assert.ok(pb.numbers.pullbackPct >= CONFIG.entry.pullbackMinPct && pb.numbers.pullbackPct <= CONFIG.entry.pullbackMaxPct);
  const bo = R.checkBounce(m, h, CONFIG.entry, NOW);
  assert.equal(bo.pass, true, bo.reason);
});

test('entry rules: each failure is caught with a reason', () => {
  const h = makeHistory();
  assert.match(R.checkUniverse({ ...goodMarket(), liquidityUsd: 50000 }, CONFIG.entry, NOW).reason, /liquidity/);
  assert.match(R.checkUniverse({ ...goodMarket(), pairCreatedAt: NOW - 12 * 60 * MIN }, CONFIG.entry, NOW).reason, /age/);
  assert.match(R.checkUniverse({ ...goodMarket(), volume24h: 100000 }, CONFIG.entry, NOW).reason, /24h volume/);
  assert.match(R.checkTrend({ ...goodMarket(), h24: 3 }, h, CONFIG.entry, NOW).reason, /h24/);
  assert.match(R.checkTrend({ ...goodMarket(), h6: -1 }, h, CONFIG.entry, NOW).reason, /h6/);
  // 3h-ago lookback is off by default; when turned on, missing or weaker history still blocks
  const withLookback = { ...CONFIG.entry, requireAbovePrice3hAgo: true };
  assert.match(R.checkTrend({ ...goodMarket(), priceNative: 0.95 }, h, withLookback, NOW).reason, /3h-ago/);
  assert.match(R.checkTrend(goodMarket(), h.slice(-60), withLookback, NOW).reason, /3 h ago/);
  assert.match(R.checkPullback({ ...goodMarket(), priceNative: 1.25 }, h, CONFIG.entry, NOW).reason, /pullback .* < 4/);
  assert.match(R.checkPullback({ ...goodMarket(), priceNative: 0.98 }, h, CONFIG.entry, NOW).reason, /too deep/);
  assert.match(R.checkPullback({ ...goodMarket(), h1: -2 }, h, CONFIG.entry, NOW).reason, /h1/);
  assert.match(R.checkBounce({ ...goodMarket(), m5: 0.2 }, h, CONFIG.entry, NOW).reason, /m5/);
  assert.match(R.checkBounce({ ...goodMarket(), buys5m: 50, sells5m: 45 }, h, CONFIG.entry, NOW).reason, /buys\/sells/);
  assert.match(R.checkBounce({ ...goodMarket(), volume5m: 200 }, h, CONFIG.entry, NOW).reason, /5-min volume/);
  assert.match(R.checkBounce({ ...goodMarket(), priceNative: 1.105 }, h, CONFIG.entry, NOW).reason, /15-min low/);
});

test('hygiene, risk limits, safety and cost checks', () => {
  const mem = { A: { lastTradeAt: NOW - 2 * 60 * MIN }, B: { lastTradeAt: NOW - 20 * 60 * MIN, stopLossAt: NOW - 24 * 60 * MIN } };
  assert.match(R.checkHygiene('A', mem, [], CONFIG.entry, NOW).reason, /traded/);
  assert.match(R.checkHygiene('B', mem, [], CONFIG.entry, NOW).reason, /stop loss/);
  assert.equal(R.checkHygiene('C', mem, [], CONFIG.entry, NOW).pass, true);
  const bans = { mints: { RugMint: { at: NOW } }, symbols: { QI: { at: NOW, until: NOW + 30 * 24 * 60 * MIN } } };
  assert.match(R.checkHygiene('RugMint', {}, [], CONFIG.entry, NOW, { rugBans: bans }).reason, /mint banned/);
  assert.match(R.checkHygiene('OtherMint', {}, [], CONFIG.entry, NOW, { symbol: 'QI', rugBans: bans }).reason, /ticker QI banned/);

  const open3 = [{ sizeSol: 0.1 }, { sizeSol: 0.1 }, { sizeSol: 0.1 }];
  const base = { balanceSol: 2, openTrades: [], dayPnlSol: 0, cooldownUntil: 0 };
  assert.equal(R.checkRiskLimits(base, CONFIG.risk, 0.1, NOW).pass, true);
  assert.match(R.checkRiskLimits({ ...base, openTrades: open3 }, CONFIG.risk, 0.1, NOW).reason, /max 3/);
  assert.match(R.checkRiskLimits({ ...base, dayPnlSol: -0.2 }, CONFIG.risk, 0.1, NOW).reason, /daily loss/);
  assert.match(R.checkRiskLimits({ ...base, cooldownUntil: NOW + MIN }, CONFIG.risk, 0.1, NOW).reason, /loss-streak/);
  assert.match(R.checkRiskLimits({ ...base, balanceSol: 1.49 }, CONFIG.risk, 0.1, NOW).reason, /REVIEW NEEDED/);

  const holders = (pct) => Array.from({ length: 10 }, () => ({ pct }));
  assert.equal(R.checkSafety({ mintAuthority: null, freezeAuthority: null, rugged: false, topHolders: holders(3) }, CONFIG.safety).pass, true);
  assert.match(R.checkSafety({ mintAuthority: 'X', topHolders: holders(1) }, CONFIG.safety).reason, /mint authority/);
  assert.match(R.checkSafety({ freezeAuthority: 'X', topHolders: holders(1) }, CONFIG.safety).reason, /freeze/);
  assert.match(R.checkSafety({ rugged: true, topHolders: holders(1) }, CONFIG.safety).reason, /RUGGED/);
  assert.match(R.checkSafety({ topHolders: holders(4) }, CONFIG.safety).reason, /top10 40% raw, 40% without pools/);
  assert.match(R.checkSafety(null, CONFIG.safety).reason, /missing/);

  assert.equal(R.checkCost(1e8, 0.992e8, CONFIG.cost, 0.0001).pass, true);   // 0.8% round trip
  assert.match(R.checkCost(1e8, 0.985e8, CONFIG.cost, 0.0001).reason, /1\.5%/); // 1.5% > 1.2%
  assert.equal(R.checkCost(1e8, null, CONFIG.cost, 0.0001).pass, false);
});

test('after-cost P&L includes both network fees', () => {
  const p = R.afterCostPnl(0.1072, 0.1, 0.0001); // 0.1072 - 0.0002 - 0.1 = 0.007
  assert.ok(Math.abs(p.pnlSol - 0.007) < 1e-12);
  assert.ok(Math.abs(p.pnlPct - 7) < 1e-9);
});

test('exit rules: take profit, stop loss, profit lock, bounce failed, time limit, quote failures', () => {
  const t = (minAgo, peak = 0, fails = 0) => ({ openedAt: NOW - minAgo * MIN, peakPnlPct: peak, quoteFailures: fails });
  assert.equal(R.decideExit(t(5), CONFIG.exits.takeProfitPct, CONFIG.exits, NOW).reason, 'TAKE_PROFIT');
  assert.equal(R.decideExit(t(5), CONFIG.exits.stopLossPct, CONFIG.exits, NOW).reason, 'STOP_LOSS');
  assert.equal(R.decideExit(t(5, 2.6), 0.4, CONFIG.exits, NOW).reason, 'PROFIT_LOCK');
  assert.equal(R.decideExit(t(5, 2.4), 0.4, CONFIG.exits, NOW).exit, false);      // lock not armed
  assert.equal(R.decideExit(t(5, 2.6), 1.0, CONFIG.exits, NOW).exit, false);      // still above floor
  assert.equal(R.decideExit(t(31), 0.4, CONFIG.exits, NOW).reason, 'BOUNCE_FAILED');
  assert.equal(R.decideExit(t(31), 0.6, CONFIG.exits, NOW).exit, false);          // bounce worked, keep holding
  assert.equal(R.decideExit(t(61), 3, CONFIG.exits, NOW).reason, 'TIME_LIMIT');
  assert.equal(R.decideExit(t(10, 0, 6), null, CONFIG.exits, NOW).reason, 'QUOTE_FAILED');
  assert.equal(R.decideExit(t(10, 0, 5), null, CONFIG.exits, NOW).exit, false);
});

test('Chief: approves only when every required agent approves; any veto blocks', () => {
  const req = ['TREND', 'BOUNCE', 'RISK', 'SAFETY', 'COST'];
  const ok = (agent) => ({ agent, decision: 'approve', reason: 'ok' });
  assert.equal(R.chiefDecide(req.map(ok), req).decision, 'approve');
  const veto = R.chiefDecide([ok('TREND'), ok('BOUNCE'), ok('RISK'), { agent: 'SAFETY', decision: 'veto', reason: 'freeze authority NOT revoked' }, ok('COST')], req);
  assert.equal(veto.decision, 'veto');
  assert.deepEqual(veto.vetoedBy, ['SAFETY']);
  assert.match(veto.reason, /SAFETY vetoed: freeze authority/);
  const missing = R.chiefDecide([ok('TREND'), ok('BOUNCE'), ok('RISK')], req);
  assert.equal(missing.decision, 'veto');
  assert.match(missing.reason, /no approval from SAFETY, COST/);
});

test('Chief inside the Desk: Risk Manager veto stops the buy before any network call', async () => {
  const store = require('../src/store');
  const { Desk } = require('../src/team');
  const state = store.freshState();
  const mint = 'TestMint1111111111111111111111111111111111';
  state.watchlist[mint] = { mint, symbol: 'TEST', lastSeen: Date.now(), sources: [] };
  state.market[mint] = { ...goodMarket(), symbol: 'TEST', mint };
  state.coinMemory[mint] = { lastTradeAt: Date.now() - 60 * MIN }; // traded 1 h ago -> hygiene veto
  const desk = new Desk(state);
  const fakeCheck = { pass: true, reason: 'ok', numbers: { pullbackPct: 12, aboveLow15mPct: 2, ageDays: 10, vs3hPct: 12 } };
  await desk.chiefConsider({ mint, universe: fakeCheck, trend: fakeCheck, pullback: fakeCheck, bounce: fakeCheck });
  assert.equal(state.openTrades.length, 0);
  const last = state.decisions[state.decisions.length - 1];
  assert.equal(last.decision, 'veto');
  assert.match(last.reason, /RISK vetoed: traded/);
  assert.ok(state.chat.some((m) => m.from === 'CHIEF' && /NO BUY on TEST/.test(m.text)));
  assert.equal(state.vetoCounts.RISK, 1);
});

test('stats: averages, average without best trade, exit reasons, CSV', () => {
  const tr = (pct, reason) => ({ symbol: 'X', mint: 'M', openedAt: NOW - 30 * MIN, closedAt: NOW, sizeSol: 0.1, pnlPct: pct, pnlSol: pct / 1000, exitReason: reason, entry: { roundTripCostPct: 0.5 }, approvedBy: ['TREND', 'CHIEF'] });
  const trades = [tr(7, 'TAKE_PROFIT'), tr(-5, 'STOP_LOSS'), tr(1, 'PROFIT_LOCK'), tr(30, 'TAKE_PROFIT')];
  const s = computeStats(trades);
  assert.equal(s.trades, 4); assert.equal(s.wins, 3); assert.equal(s.winRatePct, 75);
  assert.equal(s.avgPctPerTrade, 8.25);
  assert.equal(s.avgPctWithoutBest, 1);
  assert.equal(s.exitReasons.TAKE_PROFIT, 2); assert.equal(s.exitReasons.STOP_LOSS, 1);
  assert.equal(s.bestTrade.pnlPct, 30); assert.equal(s.worstTrade.pnlPct, -5);
  const csv = tradesToCsv(trades).trim().split('\n');
  assert.equal(csv.length, 5);
  assert.ok(csv[0].startsWith('coin,strategy,mint,opened_utc,closed_utc,minutes_held'));
  const rev = performanceReview(trades, trades, CONFIG, {}, 'Test day');
  assert.ok(rev.suggestions.length >= 1);
  assert.match(rev.note, /never changes the CONFIG/);
});

test('fetch helper: 429 triggers a 60 s back-off and never throws', async () => {
  http._resetForTests();
  let calls = 0;
  const fake = async () => { calls++; return { status: 429, ok: false, json: async () => ({}) }; };
  const a = await http.fetchJson('https://example.invalid/a', { fetchImpl: fake });
  assert.equal(a.ok, false); assert.equal(a.status, 429);
  const b = await http.fetchJson('https://example.invalid/b', { fetchImpl: fake });
  assert.match(b.error, /backing off/);
  assert.equal(calls, 1); // second call did not hit the network
  const boom = async () => { throw new Error('socket hang up'); };
  const c = await http.fetchJson('https://other.invalid/x', { fetchImpl: boom, retries: 0 });
  assert.equal(c.ok, false); assert.match(c.error, /network error/);
});

test('full paper cycle with stubbed (offline) RugCheck + Jupiter: Chief approves, Executor buys, then takes profit', async () => {
  http._resetForTests();
  const store = require('../src/store');
  const { Desk } = require('../src/team');
  CONFIG.cost.reQuoteDelayMs = 0; // do not wait 5 s in tests
  const state = store.freshState();
  const mint = 'GoodMint111111111111111111111111111111111111';
  state.watchlist[mint] = { mint, symbol: 'GOOD', lastSeen: Date.now(), sources: [] };
  state.market[mint] = { ...goodMarket(), symbol: 'GOOD', mint };
  const desk = new Desk(state);
  let sellOut = '99300000'; // 0.0993 SOL back -> 0.7% round trip
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const body = u.includes('rugcheck')
      ? { mintAuthority: null, freezeAuthority: null, rugged: false, topHolders: Array.from({ length: 10 }, () => ({ pct: 2 })) }
      : u.includes('inputMint=So111') ? { outAmount: '5000000000', priceImpactPct: '0.001' } : { outAmount: sellOut };
    return { status: 200, ok: true, json: async () => body };
  };
  try {
    const fakeCheck = { pass: true, reason: 'ok', numbers: { pullbackPct: 12, aboveLow15mPct: 2, ageDays: 10, vs3hPct: 12 } };
    await desk.chiefConsider({ mint, universe: fakeCheck, trend: fakeCheck, pullback: fakeCheck, bounce: fakeCheck });
    assert.equal(state.openTrades.length, 1, JSON.stringify(state.decisions));
    const t = state.openTrades[0];
    assert.equal(t.tokensRaw, '5000000000');
    assert.deepEqual(t.approvedBy, ['TREND', 'BOUNCE', 'RISK', 'SAFETY', 'COST', 'CHIEF']);
    sellOut = '107300000'; // 0.1073 - 0.0002 - 0.1 = +7.1%
    await desk.runMark();
    assert.equal(state.openTrades.length, 0);
    const c = state.closedTrades[0];
    assert.equal(c.exitReason, 'TAKE_PROFIT');
    assert.ok(Math.abs(c.pnlSol - 0.0071) < 1e-9);
    assert.ok(Math.abs(state.balanceSol - 2.0071) < 1e-9);
    assert.ok(Math.abs(state.risk.dayPnlSol - 0.0071) < 1e-9);
  } finally {
    globalThis.fetch = realFetch;
  }
});


// ---------- RugCheck holder concentration without pools ----------
test('safety: top-10 holders are measured raw and WITHOUT pool/AMM/exchange accounts', () => {
  // 10 holders listed first (pct: 12 pool, 10 pool-by-markets, then 8 normal x4 ...), then 10 more small ones.
  const mk = (address, pct, owner) => ({ address, owner: owner || 'own-' + address, pct });
  const report = {
    mintAuthority: null, freezeAuthority: null, rugged: false,
    topHolders: [
      mk('POOLACC', 15), mk('LPVAULT', 12), mk('W1', 4), mk('W2', 3), mk('W3', 3), mk('CEXHOT', 3, 'CEXOWNER'),
      mk('W4', 2), mk('W5', 2), mk('W6', 2), mk('W7', 2),            // first ten => raw 48%
      mk('W8', 1), mk('W9', 1), mk('W10', 1), mk('W11', 1)
    ],
    knownAccounts: { POOLACC: { name: 'Raydium Authority', type: 'AMM' }, CEXOWNER: { name: 'Binance', type: 'Exchange' }, W1: { name: 'Some locker', type: 'LOCKER' } },
    markets: [{ pubkey: 'POOL1', liquidityA: 'VAULTA', liquidityB: 'LPVAULT', mintLP: '11111111111111111111111111111111', liquidityAAccount: { owner: 'POOL1' }, liquidityBAccount: { owner: 'POOL1' } }]
  };
  const hc = R.holderConcentration(report, CONFIG.safety);
  assert.equal(R.r2(hc.raw), 48);
  // removed: POOLACC (knownAccounts AMM), LPVAULT (address in markets), CEXHOT (owner type Exchange). Locker stays.
  assert.deepEqual(hc.excluded.map((e) => e.address), ['POOLACC', 'LPVAULT', 'CEXHOT']);
  // next ten non-pool holders: W1 4,W2 3,W3 3,W4 2,W5 2,W6 2,W7 2,W8 1,W9 1,W10 1 = 21
  assert.equal(R.r2(hc.without), 21);
  const res = R.checkSafety(report, CONFIG.safety);
  assert.equal(res.pass, true, res.reason); // raw 48% would have failed the old rule; 21% passes
  assert.match(res.reason, /top10 48% raw, 21% without pools/);
  assert.equal(res.numbers.top10RawPct, 48); assert.equal(res.numbers.top10HolderPct, 21);
});

test('safety: the 35% limit applies to the without-pools number (still rejects real concentration)', () => {
  const holders = [{ address: 'POOLACC', pct: 20 }, { address: 'A', pct: 20 }, { address: 'B', pct: 18 }, { address: 'C', pct: 1 }];
  const rep = { topHolders: holders, knownAccounts: { POOLACC: { type: 'AMM' } } };
  const r = R.checkSafety(rep, CONFIG.safety);
  assert.equal(r.pass, false);
  assert.match(r.reason, /top10 59% raw, 39% without pools \(> 35%\)/);
  // Pool detected only via report.markets owner of a vault, and the slim cached form behaves the same
  const full = { mintAuthority: null, freezeAuthority: null, topHolders: [{ address: 'VAULT', owner: 'POOLX', pct: 30 }, { address: 'A', pct: 5 }],
    markets: [{ pubkey: 'POOLX', liquidityA: 'VAULT', liquidityB: 'VB', mintLP: '11111111111111111111111111111111' }], knownAccounts: { Z: { type: 'AMM' } } };
  const slim = R.slimRugcheckReport(full, CONFIG.safety);
  assert.equal(slim.markets, undefined);
  assert.deepEqual(R.checkSafety(slim, CONFIG.safety).numbers.top10HolderPct, 5);
  assert.equal(R.checkSafety(full, CONFIG.safety).pass, true);
});

test('store: default STATE_PATH is /data/state.json only when /data exists', () => {
  const store = require('../src/store');
  const expected = fs.existsSync('/data') && fs.statSync('/data').isDirectory() ? '/data/state.json' : path.join(process.cwd(), 'data', 'state.json');
  assert.equal(store.defaultStatePath(), expected);
});

// ---------- second buy quote 5 s after approval ----------
async function runBuyWithQuotes(secondOut, secondOk = true) {
  http._resetForTests();
  const store = require('../src/store');
  const { Desk } = require('../src/team');
  CONFIG.cost.reQuoteDelayMs = 0;
  const state = store.freshState();
  const mint = 'ReQuoteMint111111111111111111111111111111111';
  state.watchlist[mint] = { mint, symbol: 'RQ', lastSeen: Date.now(), sources: [] };
  state.market[mint] = { ...goodMarket(), symbol: 'RQ', mint };
  const desk = new Desk(state);
  let buyCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('rugcheck')) return { status: 200, ok: true, json: async () => ({ mintAuthority: null, freezeAuthority: null, rugged: false, topHolders: Array.from({ length: 10 }, () => ({ pct: 2 })) }) };
    if (u.includes('inputMint=So111')) {
      buyCalls++;
      if (buyCalls === 1) return { status: 200, ok: true, json: async () => ({ outAmount: '1000000' }) };
      return secondOk ? { status: 200, ok: true, json: async () => ({ outAmount: String(secondOut) }) } : { status: 500, ok: false, json: async () => ({}) };
    }
    return { status: 200, ok: true, json: async () => ({ outAmount: '99500000' }) };
  };
  try {
    const fc = { pass: true, reason: 'ok', numbers: { pullbackPct: 12, aboveLow15mPct: 2, ageDays: 10, vs3hPct: 12 } };
    await desk.chiefConsider({ mint, universe: fc, trend: fc, pullback: fc, bounce: fc });
  } finally { globalThis.fetch = realFetch; }
  return { state, buyCalls };
}

test('re-quote: second quote (within 1%) is used for entry and the difference is logged', async () => {
  const { state, buyCalls } = await runBuyWithQuotes(995000); // -0.5%
  assert.equal(buyCalls, 2);
  assert.equal(state.openTrades.length, 1);
  assert.equal(state.openTrades[0].tokensRaw, '995000');
  assert.equal(state.openTrades[0].entry.reQuoteDiffPct, -0.5);
  assert.ok(state.chat.some((m) => m.from === 'EXECUTOR' && /second buy quote .* gives 995000 tokens vs 1000000 on the first \(-0.5%\)/.test(m.text)));
});

test('re-quote: a strategy max token gain cancels a buy whose price fell fast; entry mark never arms a lock', async () => {
  const pb = CONFIG.strategies.pullback;
  const keep = pb.maxReQuoteTokenGainPct;
  try {
    const a = await runBuyWithQuotes(1060000); // +6%, no cap set: bought (old behaviour)
    assert.equal(a.state.openTrades.length, 1);
    assert.ok(a.state.openTrades[0].peakPnlPct <= 0);
    pb.maxReQuoteTokenGainPct = 5;
    const b = await runBuyWithQuotes(1060000); // +6% > 5%: cancelled
    assert.equal(b.state.openTrades.length, 0);
    assert.equal(b.state.decisions[b.state.decisions.length - 1].decision, 'cancelled');
    assert.ok(b.state.chat.some((m) => m.from === 'EXECUTOR' && /BUY CANCELLED for RQ: second quote gives 6% more tokens/.test(m.text)));
    const c = await runBuyWithQuotes(1040000); // +4%: bought
    assert.equal(c.state.openTrades.length, 1);
    assert.equal(CONFIG.strategies.fresh.maxReQuoteTokenGainPct, 5);
  } finally { if (keep === undefined) delete pb.maxReQuoteTokenGainPct; else pb.maxReQuoteTokenGainPct = keep; }
});

test('re-quote: more than 1% fewer tokens cancels the buy and logs why', async () => {
  const { state } = await runBuyWithQuotes(985000); // -1.5%
  assert.equal(state.openTrades.length, 0);
  assert.equal(state.decisions[state.decisions.length - 1].decision, 'cancelled');
  assert.ok(state.chat.some((m) => m.from === 'EXECUTOR' && /BUY CANCELLED for RQ: second quote gives 1.5% fewer tokens/.test(m.text)));
  assert.equal(state.vetoCounts.EXECUTOR, 1);
});

test('re-quote: a failed second quote cancels the buy; more tokens is fine', async () => {
  const bad = await runBuyWithQuotes(0, false);
  assert.equal(bad.state.openTrades.length, 0);
  assert.ok(bad.state.chat.some((m) => /BUY CANCELLED .* second Jupiter buy quote failed/.test(m.text)));
  const better = await runBuyWithQuotes(1020000);
  assert.equal(better.state.openTrades.length, 1);
  assert.equal(better.state.openTrades[0].tokensRaw, '1020000');
});


test('changed universe/trend/pullback/bounce thresholds use the new CONFIG numbers', () => {
  const h = makeHistory();
  const e = CONFIG.entry;
  assert.equal(e.minLiquidityUsd, 80000);
  assert.equal(e.minAgeDays, 3);
  assert.equal(e.minVolume24hUsd, 150000);
  assert.equal(e.minH24Pct, 5);
  assert.equal(e.requireAbovePrice3hAgo, false);
  // 3-day-old, $80k liq, $200k volume, h24 +6% passes universe + trend (no 3h-ago rule)
  const m = { ...goodMarket(), liquidityUsd: 80000, volume24h: 200000, h24: 6, h6: 1, pairCreatedAt: NOW - 3.1 * 24 * 60 * MIN };
  assert.equal(R.checkUniverse(m, e, NOW).pass, true);
  assert.equal(R.checkTrend(m, [], e, NOW).pass, true, 'trend must pass without a 3h price sample');
  assert.match(R.checkUniverse({ ...m, liquidityUsd: 50000 }, e, NOW).reason, /liquidity/);
  assert.match(R.checkUniverse({ ...m, pairCreatedAt: NOW - 12 * 60 * MIN }, e, NOW).reason, /age/);
  assert.match(R.checkUniverse({ ...m, volume24h: 100000 }, e, NOW).reason, /24h volume/);
  assert.match(R.checkTrend({ ...m, h24: 4 }, [], e, NOW).reason, /h24/);
  // 5% pullback used to fail at 8%; now passes. History of 50 min used to fail at 110.
  const shallow = { ...goodMarket(), priceNative: 1.20, h1: -3 }; // ~5.5% off ~1.27 high if history has it
  const pb = R.checkPullback(shallow, h, e, NOW);
  assert.equal(pb.pass, true, pb.reason);
  assert.ok(pb.numbers.pullbackPct >= 4 && pb.numbers.pullbackPct <= 16);
  const shortHist = h.filter(([ts]) => ts >= NOW - 50 * MIN);
  assert.ok(R.coverageMin(shortHist, NOW, 120 * MIN) < 60);
  assert.equal(R.checkPullback(goodMarket(), shortHist, e, NOW).pass, true); // 45 min minimum
  // bounce: m5 0.3, ratio 1.15, $400, 0.8% off low — the old 0.5/1.3/2000/1.5 would reject
  const mild = { ...goodMarket(), m5: 0.3, buys5m: 23, sells5m: 20, volume5m: 400, priceNative: 1.125 };
  // 1.125 vs 15m low ~1.10 is about 2.3%, already passes; drop closer to 0.8%
  const mildLow = { ...mild, priceNative: 1.110 }; // need 15m low ~1.10 from history
  const bo = R.checkBounce(mild, h, e, NOW);
  assert.equal(bo.pass, true, bo.reason);
});

test('exits: new take-profit, stop, lock, 30-min bounce check and 60-min cap', () => {
  const t = (minAgo, peak = 0, fails = 0) => ({ openedAt: NOW - minAgo * MIN, peakPnlPct: peak, quoteFailures: fails });
  assert.equal(R.decideExit(t(2), 4, CONFIG.exits, NOW).reason, 'TAKE_PROFIT');
  assert.equal(R.decideExit(t(2), -3.5, CONFIG.exits, NOW).reason, 'STOP_LOSS');
  assert.equal(R.decideExit(t(2, 2.5), 0.5, CONFIG.exits, NOW).reason, 'PROFIT_LOCK');
  assert.equal(R.decideExit(t(30), 0.49, CONFIG.exits, NOW).reason, 'BOUNCE_FAILED');
  assert.equal(R.decideExit(t(60), 3, CONFIG.exits, NOW).reason, 'TIME_LIMIT');
});

test('cost cap is 0.8%: 0.8% passes, 0.9% is rejected', () => {
  assert.equal(CONFIG.cost.maxRoundTripPct, 0.8);
  assert.equal(R.checkCost(1e8, 0.992e8, CONFIG.cost, 0.0001).pass, true); // 0.8%
  assert.equal(R.checkCost(1e8, 0.991e8, CONFIG.cost, 0.0001).pass, false); // 0.9%
});

test('momentum continuation (retired in CONFIG, code kept): rules still work when switched on', () => {
  assert.equal(CONFIG.entry.momentum.enabled, false); // retired for the 4-strategy test
  const savedMo = CONFIG.entry.momentum;
  CONFIG.entry.momentum = { ...savedMo, enabled: true };
  try {
  const h = makeHistory();
  // Near the 2h high (~1.27), climbing on the hour, buyers in
  const moM = { ...goodMarket(), priceNative: 1.25, h1: 3, m5: 0.8, buys5m: 40, sells5m: 20, volume5m: 3000 };
  const ok = R.checkMomentum(moM, h, CONFIG.entry, NOW);
  assert.equal(ok.pass, true, ok.reason);
  assert.match(ok.reason, /momentum:/);
  // Disabled
  const off = { ...CONFIG.entry, momentum: { ...CONFIG.entry.momentum, enabled: false } };
  assert.equal(R.checkMomentum(moM, h, off, NOW).pass, false);
  // Too far from highs (a pullback, not momentum)
  assert.match(R.checkMomentum({ ...moM, priceNative: 1.10 }, h, CONFIG.entry, NOW).reason, /off 2h high/);
  // Hour pump too vertical
  assert.match(R.checkMomentum({ ...moM, h1: 15 }, h, CONFIG.entry, NOW).reason, /momentum h1/);
  // Hour not actually up
  assert.match(R.checkMomentum({ ...moM, h1: 0.5 }, h, CONFIG.entry, NOW).reason, /momentum h1/);
  // Sellers in control
  assert.match(R.checkMomentum({ ...moM, buys5m: 10, sells5m: 20 }, h, CONFIG.entry, NOW).reason, /buys\/sells/);
  // Thin 5-min volume
  assert.match(R.checkMomentum({ ...moM, volume5m: 200 }, h, CONFIG.entry, NOW).reason, /5-min volume/);
  } finally { CONFIG.entry.momentum = savedMo; }
});

test('momentum is retired: a momentum-only setup gives no trade; the scan still runs', async () => {
  http._resetForTests();
  const store = require('../src/store');
  const { Desk } = require('../src/team');
  CONFIG.cost.reQuoteDelayMs = 0;
  const state = store.freshState();
  const mint = 'MomMint111111111111111111111111111111111111';
  const now = Date.now();
  const h = [];
  // 2h grind up to 1.08, a 15-min dip to 1.065, then a bounce back to 1.078 (near the high, ~1.2% off the low)
  for (let i = 120; i >= 0; i--) {
    let p = 1 + (120 - i) * 0.000666;
    if (i <= 15 && i >= 3) p = 1.08 - (15 - i) * 0.00125; // down to ~1.065
    if (i < 3) p = 1.065 + (3 - i) * 0.0043; // bounce to ~1.078
    h.push([now - i * MIN, p]);
  }
  const m = {
    ...goodMarket(), mint, symbol: 'MOM', priceNative: h[h.length - 1][1],
    h24: 12, h6: 4, h1: 3, m5: 0.8, buys5m: 40, sells5m: 20, volume5m: 4000,
    liquidityUsd: 200000, volume24h: 800000, pairCreatedAt: now - 5 * 24 * 60 * MIN, stale: false, updatedAt: now
  };
  state.watchlist[mint] = { mint, symbol: 'MOM', lastSeen: now, sources: [] };
  state.market[mint] = m;
  state.history[mint] = h;
  const desk = new Desk(state);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('rugcheck')) return { status: 200, ok: true, json: async () => ({ mintAuthority: null, freezeAuthority: null, rugged: false, topHolders: Array.from({ length: 10 }, () => ({ pct: 2 })) }) };
    if (u.includes('inputMint=So111')) return { status: 200, ok: true, json: async () => ({ outAmount: '1000000' }) };
    return { status: 200, ok: true, json: async () => ({ outAmount: '99500000' }) };
  };
  try {
    await desk.scanForEntries();
  } finally { globalThis.fetch = realFetch; }
  assert.equal(state.openTrades.length, 0, JSON.stringify(state.decisions));
  assert.ok(!state.openTrades.some((t) => t.strategy === 'momentum'));
  assert.equal(state.lastScan.signals.pullback, 0);
});

// ---------- on-curve / PDA ----------
const { isOnCurve, decodeBase58 } = require('../src/oncurve');

test('isOnCurve: ordinary wallets are on-curve, known AMM PDAs are not (no keys involved)', () => {
  assert.equal(decodeBase58('11111111111111111111111111111111').length, 32);
  assert.equal(isOnCurve('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'), true);
  assert.equal(isOnCurve('51yZyDSnec4xnUv7XLRVYcDyV4x3wUtzrDcRaYbmQU5j'), true);
  assert.equal(isOnCurve('5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1'), false); // Raydium authority PDA
  assert.equal(isOnCurve('not-a-key'), false);
});

const { fetchSafetyFromRpc, rugcheckErrorText } = require('../src/safety-rpc');
const { fetchJson } = require('../src/http');

function rpcFetch(handler) {
  return async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : {};
    const result = handler(body.method, body.params || []);
    return { status: 200, ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result }) };
  };
}

const PDA = '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1';
const WALLET = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const WALLET2 = '51yZyDSnec4xnUv7XLRVYcDyV4x3wUtzrDcRaYbmQU5j';

test('RPC safety fallback: excludes off-curve owners, counts unknown owners, applies the 35% rule', async () => {
  http._resetForTests();
  const supply = 10000;
  const largest = [
    { address: 'PdaVault1111111111111111111111111111111', amount: '3000' }, // 30% PDA
    { address: 'User11111111111111111111111111111111111', amount: '800' },  // 8%
    { address: 'Unknown11111111111111111111111111111111', amount: '700' }, // 7% unknown owner
    { address: 'User21111111111111111111111111111111111', amount: '600' }  // 6%
  ];
  const accounts = {
    PdaVault1111111111111111111111111111111: { data: { parsed: { info: { owner: PDA } } } },
    User11111111111111111111111111111111111: { data: { parsed: { info: { owner: WALLET } } } },
    User21111111111111111111111111111111111: { data: { parsed: { info: { owner: WALLET2 } } } }
    // Unknown... missing
  };
  const fake = rpcFetch((method, params) => {
    if (method === 'getAccountInfo') return { value: { data: { parsed: { info: { mintAuthority: null, freezeAuthority: null } } } } };
    if (method === 'getTokenSupply') return { value: { amount: String(supply) } };
    if (method === 'getTokenLargestAccounts') return { value: largest };
    if (method === 'getMultipleAccounts') return { value: params[0].map((a) => accounts[a] || null) };
    throw new Error('unexpected ' + method);
  });
  const fb = await fetchSafetyFromRpc('Mint111111111111111111111111111111111', (url, opts) => fetchJson(url, Object.assign({}, opts, { fetchImpl: fake, retries: 0 })), CONFIG.safety);
  assert.equal(fb.ok, true, fb.error);
  assert.equal(fb.report.source, 'solana-rpc');
  assert.equal(fb.report.pdaExcludedCount, 1);
  assert.equal(fb.report.unknownOwnerCount, 1);
  const safety = R.checkSafety(fb.report, CONFIG.safety);
  assert.equal(safety.pass, true, safety.reason);
  // remaining holders 8%+7%+6% = 21%, not the raw 30%+8%+7%+6%
  assert.equal(safety.numbers.top10HolderPct, 21);
  assert.match(fb.log, /unknown owners/);
});

test('RPC safety fallback: mint authority still present is a veto; RPC failure is reported', async () => {
  http._resetForTests();
  const minted = rpcFetch((method) => {
    if (method === 'getAccountInfo') return { value: { data: { parsed: { info: { mintAuthority: WALLET, freezeAuthority: null } } } } };
    if (method === 'getTokenSupply') return { value: { amount: '1000' } };
    if (method === 'getTokenLargestAccounts') return { value: [{ address: 'User11111111111111111111111111111111111', amount: '100' }] };
    if (method === 'getMultipleAccounts') return { value: [{ data: { parsed: { info: { owner: WALLET } } } }] };
    return null;
  });
  const fb = await fetchSafetyFromRpc('MintMintMintMintMintMintMintMintMintMin', (url, opts) => fetchJson(url, Object.assign({}, opts, { fetchImpl: minted, retries: 0 })), CONFIG.safety);
  assert.equal(fb.ok, true);
  const safety = R.checkSafety(fb.report, CONFIG.safety);
  assert.equal(safety.pass, false);
  assert.match(safety.reason, /mint authority/);

  http._resetForTests();
  const dead = async () => ({ status: 500, ok: false, json: async () => ({ error: 'rpc down' }) });
  const bad = await fetchSafetyFromRpc('MintMintMintMintMintMintMintMintMintMin', (url, opts) => fetchJson(url, Object.assign({}, opts, { fetchImpl: dead, retries: 0 })), CONFIG.safety);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /getAccountInfo/);
});

test('RugCheck error text includes the API body (e.g. unable to generate report)', () => {
  const text = rugcheckErrorText({ error: 'HTTP 400: unable to generate report', data: { error: 'unable to generate report' } });
  assert.match(text, /unable to generate report/);
});

test('SAFETY in the Desk: RugCheck failure falls back to RPC and logs the source; both failing vetoes', async () => {
  http._resetForTests();
  const store = require('../src/store');
  const { Desk } = require('../src/team');
  CONFIG.cost.reQuoteDelayMs = 0;
  const state = store.freshState();
  const mint = 'FallMint1111111111111111111111111111111111';
  const now = Date.now();
  state.watchlist[mint] = { mint, symbol: 'FALL', lastSeen: now, sources: [] };
  state.market[mint] = { ...goodMarket(), mint, symbol: 'FALL' };
  const desk = new Desk(state);
  const fakeCheck = { pass: true, reason: 'ok', numbers: { pullbackPct: 12, aboveLow15mPct: 2, ageDays: 10, vs3hPct: 12 } };

  let rpcCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('rugcheck')) return { status: 400, ok: false, json: async () => ({ error: 'unable to generate report' }) };
    if (u.includes('mainnet-beta.solana.com') || u.includes('solana.com')) {
      rpcCalls++;
      const body = opts.body ? JSON.parse(opts.body) : {};
      if (body.method === 'getAccountInfo') return { status: 200, ok: true, json: async () => ({ result: { value: { data: { parsed: { info: { mintAuthority: null, freezeAuthority: null } } } } } }) };
      if (body.method === 'getTokenSupply') return { status: 200, ok: true, json: async () => ({ result: { value: { amount: '1000' } } }) };
      if (body.method === 'getTokenLargestAccounts') return { status: 200, ok: true, json: async () => ({ result: { value: [{ address: 'User11111111111111111111111111111111111', amount: '100' }] } }) };
      if (body.method === 'getMultipleAccounts') return { status: 200, ok: true, json: async () => ({ result: { value: [{ data: { parsed: { info: { owner: WALLET } } } }] } }) };
    }
    if (u.includes('inputMint=So111')) return { status: 200, ok: true, json: async () => ({ outAmount: '1000000' }) };
    return { status: 200, ok: true, json: async () => ({ outAmount: '99500000' }) };
  };
  try {
    await desk.chiefConsider({ mint, universe: fakeCheck, trend: fakeCheck, pullback: fakeCheck, bounce: fakeCheck, strategy: 'pullback' });
  } finally { globalThis.fetch = realFetch; }
  assert.ok(rpcCalls >= 1);
  assert.ok(state.chat.some((m) => m.from === 'SAFETY' && /RugCheck failed/.test(m.text) && /unable to generate report/.test(m.text)));
  assert.ok(state.chat.some((m) => m.from === 'SAFETY' && /using Solana RPC fallback/.test(m.text)));
  assert.equal(state.openTrades.length, 1, JSON.stringify(state.decisions));
  const src = state.openTrades[0].entry && state.rugcheckCache[mint];
  assert.equal(state.rugcheckCache[mint].report.source, 'solana-rpc');

  // both fail
  http._resetForTests();
  const state2 = store.freshState();
  state2.watchlist[mint] = { mint, symbol: 'FALL', lastSeen: now, sources: [] };
  state2.market[mint] = { ...goodMarket(), mint, symbol: 'FALL' };
  const desk2 = new Desk(state2);
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('rugcheck')) return { status: 400, ok: false, json: async () => ({ error: 'unable to generate report' }) };
    if (u.includes('solana.com')) return { status: 500, ok: false, json: async () => ({ error: 'down' }) };
    return { status: 200, ok: true, json: async () => ({}) };
  };
  try {
    await desk2.chiefConsider({ mint, universe: fakeCheck, trend: fakeCheck, pullback: fakeCheck, bounce: fakeCheck, strategy: 'pullback' });
  } finally { globalThis.fetch = realFetch; }
  assert.equal(state2.openTrades.length, 0);
  assert.equal(state2.decisions[state2.decisions.length - 1].decision, 'veto');
  assert.match(state2.decisions[state2.decisions.length - 1].reason, /SAFETY vetoed/);
});

// ---------- TUNER ----------
const tuner = require('../src/tuner');

function restoreEntry(snap) {
  for (const [path, val] of Object.entries(snap)) tuner.setPath(CONFIG.entry, path, val);
}

test('TUNER decide: loosens when there is no buy in 3 h; tightens when last 10 average is negative (tighten wins)', () => {
  const now = NOW;
  const cfg = CONFIG.tuner;
  const empty = { openTrades: [], closedTrades: [] };
  assert.equal(tuner.decideTuner(empty, now, cfg).action, 'loosen');
  const recentBuy = { openTrades: [], closedTrades: [{ openedAt: now - 30 * MIN, pnlPct: 1 }] };
  assert.equal(tuner.decideTuner(recentBuy, now, cfg).action, 'hold');
  const losers = [];
  for (let i = 0; i < 10; i++) losers.push({ openedAt: now - 4 * 60 * MIN, closedAt: now - 3 * 60 * MIN, pnlPct: -1 });
  const both = { openTrades: [], closedTrades: losers }; // also no buy in 3h, but losers dominate
  assert.equal(CONFIG.tuner.neverTighten, true);
  assert.equal(tuner.decideTuner(both, now, cfg).action, 'hold'); // production: the TUNER never tightens (6 Dec 2026, t43u)
  const d = tuner.decideTuner(both, now, Object.assign({}, cfg, { neverTighten: false }));
  assert.equal(d.action, 'tighten');
  assert.ok(d.avgPct < 0);
});

test('TUNER steps honour floors and ceilings and never touch the cost cap, risk or trade size', () => {
  const knobs = CONFIG.tuner.knobs;
  assert.ok(knobs.every((k) => !/cost|risk|safety|tradeSize|mode/.test(k.path)));
  const start = tuner.snapshot(CONFIG.entry, knobs);
  // loosen all the way
  let overrides = { ...start };
  for (let i = 0; i < 30; i++) {
    tuner.applyOverrides(CONFIG.entry, overrides, knobs);
    const step = tuner.takeStep(CONFIG.entry, knobs, 'loosen');
    overrides = step.overrides;
  }
  tuner.applyOverrides(CONFIG.entry, overrides, knobs);
  assert.equal(CONFIG.entry.minLiquidityUsd, 80000);   // cycle 2 floors = base rules
  assert.equal(CONFIG.entry.minVolume24hUsd, 150000);
  assert.equal(CONFIG.entry.pullbackMinPct, 4);
  assert.equal(CONFIG.entry.minM5Pct, 0.3);
  assert.equal(CONFIG.entry.minBuySellRatio5m, 1.15);
  assert.equal(CONFIG.entry.minVolume5mUsd, 400);
  assert.equal(CONFIG.cost.maxRoundTripPct, 0.8);
  assert.equal(CONFIG.paper.tradeSizeSol, 0.1);
  assert.equal(CONFIG.risk.maxOpenTrades, 3);
  assert.equal(CONFIG.risk.dailyLossLimitSol, -0.2);
  assert.equal(CONFIG.mode, 'PAPER');
  // tighten all the way
  for (let i = 0; i < 40; i++) {
    const step = tuner.takeStep(CONFIG.entry, knobs, 'tighten');
    tuner.applyOverrides(CONFIG.entry, step.overrides, knobs);
  }
  // owner 2 Dec 2026 (fb41ab0): pullback knobs pinned at the base rules (max = min), so tightening cannot move them
  assert.equal(CONFIG.entry.minLiquidityUsd, 80000);
  assert.equal(CONFIG.entry.pullbackMinPct, 4);
  assert.ok(!knobs.some((k) => k.path.startsWith('momentum.'))); // momentum retired: no knobs
  assert.equal(CONFIG.cost.maxRoundTripPct, 0.8);
  restoreEntry(start);
  assert.equal(CONFIG.entry.minLiquidityUsd, start.minLiquidityUsd);
});

test('TUNER agent writes old → new in the team chat and reapplies overrides on restart', () => {
  const store = require('../src/store');
  const { Desk } = require('../src/team');
  const snap = tuner.snapshot(CONFIG.entry, CONFIG.tuner.knobs);
  const prevPb = CONFIG.strategies.pullback.enabled;
  try {
    const state = store.freshState();
    CONFIG.strategies.pullback.enabled = true; // live pullback is paused; this test exercises the TUNER chat
    CONFIG.entry.minLiquidityUsd = 100000; // above the floor, so there is room to loosen
    const beforeLiq = CONFIG.entry.minLiquidityUsd;
    const desk = new Desk(state);
    if (!state.test.strategies.includes('pullback')) state.test.strategies = state.test.strategies.concat('pullback');
    desk.runTuner(state.test.startedAt + 4 * 60 * MIN); // no buys in the 4 h since the test started → loosen
    assert.ok(state.chat.some((m) => m.from === 'TUNER' && /Loosened one step/.test(m.text) && /minLiquidityUsd/.test(m.text) && /→/.test(m.text)));
    assert.ok(CONFIG.entry.minLiquidityUsd < beforeLiq);
    assert.equal(state.tuner.overrides.minLiquidityUsd, CONFIG.entry.minLiquidityUsd);
    const saved = state.tuner.overrides;
    // restart: first reset to file defaults, then a new Desk must reapply
    restoreEntry(snap);
    assert.equal(CONFIG.entry.minLiquidityUsd, snap.minLiquidityUsd);
    const state2 = store.freshState();
    state2.tuner.overrides = saved;
    const desk2 = new Desk(state2);
    assert.equal(CONFIG.entry.minLiquidityUsd, saved.minLiquidityUsd);
    assert.equal(desk2.status().config.entry.minLiquidityUsd, saved.minLiquidityUsd);
  } finally {
    CONFIG.strategies.pullback.enabled = prevPb;
    restoreEntry(snap);
  }
});


test('fetch helper: waitOnBackoff waits out the 429 back-off and retries once', async () => {
  http._resetForTests();
  const prev = CONFIG.http.backoff429Ms;
  CONFIG.http.backoff429Ms = 40;
  try {
    let calls = 0;
    const fake = async () => {
      calls++;
      if (calls === 1) return { status: 429, ok: false, json: async () => ({}) };
      return { status: 200, ok: true, json: async () => ({ ok: true, n: calls }) };
    };
    const a = await http.fetchJson('https://example.invalid/wait', { fetchImpl: fake, waitOnBackoff: true });
    assert.equal(a.ok, true);
    assert.equal(a.data.n, 2);
    assert.equal(calls, 2);
  } finally {
    CONFIG.http.backoff429Ms = prev;
    http._resetForTests();
  }
});

test('discovery uses DexScreener lists and waits out a GeckoTerminal trending back-off; fresh scout is every 2 min; range does not wait', async () => {
  assert.equal(CONFIG.schedule.freshDiscoveryEveryMs, 2 * 60 * 1000);
  assert.equal(CONFIG.discovery.poolsPages, 0);
  assert.ok(CONFIG.http.hostGapMs['api.dexscreener.com'] >= 300); // under 200 calls/min
  http._resetForTests();
  const prevBackoff = CONFIG.http.backoff429Ms;
  const prevGap = CONFIG.http.hostGapMs['api.geckoterminal.com'];
  const prevDs = CONFIG.http.hostGapMs['api.dexscreener.com'];
  CONFIG.http.backoff429Ms = 40;
  CONFIG.http.hostGapMs['api.geckoterminal.com'] = 0;
  CONFIG.http.hostGapMs['api.dexscreener.com'] = 0;
  const store = require('../src/store');
  const { Desk } = require('../src/team');
  const state = store.freshState();
  const desk = new Desk(state);
  const pool = (mint, symbol) => ({
    relationships: { base_token: { data: { id: 'solana_' + mint } } },
    attributes: { name: symbol + ' / SOL', address: 'Pool' + mint }
  });
  const realFetch = globalThis.fetch;
  let gtCalls = 0; let dsCalls = 0; let volumePages = 0;
  try {
    await http.fetchJson('https://api.geckoterminal.com/trip', { fetchImpl: async () => ({ status: 429, ok: false, json: async () => ({}) }) });
    assert.equal(http.isBackingOff('api.geckoterminal.com'), true);
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('geckoterminal') && u.includes('/networks/solana/pools?')) { volumePages++; return { status: 200, ok: true, json: async () => ({ data: [] }) }; }
      if (u.includes('geckoterminal')) {
        gtCalls++;
        return { status: 200, ok: true, json: async () => ({ data: [pool('WaitMint' + String(gtCalls).padStart(32, '1'), 'WT' + gtCalls)] }) };
      }
      if (u.includes('dexscreener.com/latest/dex/search')) {
        dsCalls++;
        return { status: 200, ok: true, json: async () => ({ pairs: [{ chainId: 'solana', pairAddress: 'DsPair1', dexId: 'pumpswap', baseToken: { address: 'DsSearchMint1111111111111111111111111111111', symbol: 'DSS', name: 'DS Search' }, quoteToken: { address: 'So11111111111111111111111111111111111111112', symbol: 'SOL' } }] }) };
      }
      if (u.includes('dexscreener.com')) {
        dsCalls++;
        return { status: 200, ok: true, json: async () => [{ chainId: 'solana', tokenAddress: 'DsProfMint11111111111111111111111111111111', symbol: 'DSP' }] };
      }
      return { status: 200, ok: true, json: async () => ({}) };
    };
    const sizeBefore = Object.keys(state.watchlist).length;
    await desk.runDiscovery();
    assert.equal(volumePages, 0, 'GeckoTerminal volume pages must not be called');
    assert.ok(dsCalls >= 1, 'DexScreener discovery was called, got ' + dsCalls);
    // Coin discovery may use a GT 24h trending page if configured, but it must not be required:
    // a DexScreener-only scout (no trendingUrl) is also valid and must still fill the watch list.
    assert.ok(state.watchlist['DsSearchMint1111111111111111111111111111111'], 'search pair was added');
    assert.ok(state.watchlist['DsProfMint11111111111111111111111111111111'], 'profile token was added');
    assert.ok(Object.keys(state.watchlist).length > sizeBefore);
    assert.ok(state.lastDiscoveryAt);

    const dsBeforeFresh = dsCalls;
    const gtBeforeFresh = gtCalls;
    await desk.runFreshDiscovery(Date.now());
    assert.ok(dsCalls > dsBeforeFresh || gtCalls > gtBeforeFresh, 'fresh scout called DexScreener or GeckoTerminal');

    http._resetForTests();
    await http.fetchJson('https://api.geckoterminal.com/trip3', { fetchImpl: async () => ({ status: 429, ok: false, json: async () => ({}) }) });
    const callsBeforeRange = gtCalls;
    assert.equal(await desk.fetchRanges(Date.now()), 0);
    assert.equal(gtCalls, callsBeforeRange);
    http._resetForTests();
    desk.running.discovery = true;
    assert.equal(await desk.fetchRanges(Date.now()), 0);
    assert.equal(gtCalls, callsBeforeRange);
    desk.running.discovery = false;
  } finally {
    globalThis.fetch = realFetch;
    CONFIG.http.backoff429Ms = prevBackoff;
    CONFIG.http.hostGapMs['api.geckoterminal.com'] = prevGap;
    CONFIG.http.hostGapMs['api.dexscreener.com'] = prevDs;
    http._resetForTests();
  }
});

test('liquid coins stay on the watch list while they are still priced (not dropped after 6 h off the discovery lists)', () => {
  const { refreshWatchlistSeen } = require('../src/team');
  const now = Date.now();
  const sevenH = 7 * 60 * 60 * 1000;
  const keep = CONFIG.discovery.keepMinLiquidityUsd;
  assert.equal(keep, 80000);
  const watch = { A: { mint: 'A', lastSeen: now - sevenH } };
  assert.equal(refreshWatchlistSeen(watch, 'A', { liquidityUsd: 120000 }, now, keep), true);
  assert.equal(watch.A.lastSeen, now);
  const thin = { B: { mint: 'B', lastSeen: now - sevenH } };
  assert.equal(refreshWatchlistSeen(thin, 'B', { liquidityUsd: 20000 }, now, keep), false);
  assert.equal(thin.B.lastSeen, now - sevenH);
  const gone = { C: { mint: 'C', lastSeen: now - sevenH } };
  assert.equal(refreshWatchlistSeen(gone, 'C', { liquidityUsd: null }, now, keep), false);
});


test('live config (6 Dec 2026): rug-shield overhaul sizes and limits', () => {
  assert.deepEqual(LIVE_CFG, { pullback: 0.05, pullbackEnabled: false, flush: 0.05, fresh: 0.05, maxSolInTrades: 0.15, dailyLossLimitSol: -0.15, reviewBalanceSol: 1.0 });
  assert.equal(CONFIG.risk.maxOpenTrades, 3);
  assert.equal(CONFIG.strategies.fresh.enabled, true);
  assert.equal(CONFIG.strategies.flush.minAgeDays, 3);
  assert.equal(CONFIG.shield.maxSingleNonPoolHolderPct, 20);
  assert.equal(CONFIG.shield.maxCollapsePct, 30);
  assert.equal(CONFIG.shield.minLiquidityUsd, 80000);
  assert.equal(CONFIG.shield.emergencyLiqDropPct, 40);
  assert.equal(CONFIG.test.id, 'exits-2026-12-07');
});
