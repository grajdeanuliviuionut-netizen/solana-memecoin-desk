'use strict';
// 6 Dec 2026 (t43u): trade-flow changes. Offline: fetch is stubbed. PAPER ONLY.
const os = require('os');
const path = require('path');
const fs = require('fs');
process.env.STATE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'smd-flow-')), 'state.json');

const test = require('node:test');
const assert = require('node:assert/strict');
const { CONFIG, SOL_MINT } = require('../src/config');
const S = require('../src/strategies');
const R = require('../src/rules');
const store = require('../src/store');
const tuner = require('../src/tuner');
const http = require('../src/http');
const { decodeBase58 } = require('../src/oncurve');

const MIN = 60000;
const NOW = Date.UTC(2026, 11, 6, 20, 0, 0);
const B = CONFIG.strategies.breakout;

// ---------- BREAKOUT ----------
// 100 min of 1-min samples around 1.00 (high 1.01 earlier), now 1.02 on a volume spike
function bhist() {
  const h = [];
  for (let i = 100; i >= 6; i--) h.push([NOW - i * MIN, i === 50 ? 1.01 : 1.0 + (i % 3) * 0.002]);
  for (let i = 5; i >= 1; i--) h.push([NOW - i * MIN, 1.012 + (5 - i) * 0.002]);
  return h;
}
const bmkt = () => ({ priceNative: 1.02, liquidityUsd: 600000, pairCreatedAt: NOW - 40 * 1440 * MIN, h24: 12, m5: 0.9,
  volume5m: 80000, volume24h: 3000000, buys5m: 70, sells5m: 40 }); // 5-min average = 10 417 -> 7.7x

test('breakout entry: a 6x+ volume spike through the 2-h high on a coin with a non-negative 24 h trend passes', () => {
  const r = S.checkBreakout(bmkt(), bhist(), B, NOW);
  assert.equal(r.pass, true, r.reason);
  assert.ok(r.numbers.volumeMultiple >= 6 && r.numbers.aboveHighPct >= 0.3);
});

test('breakout entry: each rule is enforced (liquidity, age, 24 h trend, history, break of the high, volume, m5, buyers)', () => {
  const h = bhist(); const m = bmkt();
  assert.match(S.checkBreakout({ ...m, liquidityUsd: 200000 }, h, B, NOW).reason, /liquidity/);
  assert.match(S.checkBreakout({ ...m, pairCreatedAt: NOW - 2 * 1440 * MIN }, h, B, NOW).reason, /age/);
  assert.match(S.checkBreakout({ ...m, h24: -3 }, h, B, NOW).reason, /h24/);
  assert.match(S.checkBreakout({ ...m, h24: 90 }, h, B, NOW).reason, /h24/);
  assert.match(S.checkBreakout(m, h.filter(([t]) => t > NOW - 20 * MIN), B, NOW).reason, /price history/);
  assert.match(S.checkBreakout({ ...m, priceNative: 1.0105 }, h, B, NOW).reason, /needs >= \+0.3%/);
  assert.match(S.checkBreakout({ ...m, volume5m: 40000 }, h, B, NOW).reason, /24 h 5-min average/); // 3.8x < 6x
  assert.match(S.checkBreakout({ ...m, m5: -0.1 }, h, B, NOW).reason, /last 5 min/);
  assert.match(S.checkBreakout({ ...m, buys5m: 20, sells5m: 40 }, h, B, NOW).reason, /buys/);
});

test('breakout exits: -3% stop, trailing stop 2.5 points below the peak once +3% was reached, 180-min cap, quote failures', () => {
  const t = (heldMin, extra = {}) => ({ openedAt: NOW - heldMin * MIN, quoteFailures: 0, ...extra });
  assert.equal(S.decideExitBreakout(t(5), -3.1, B, NOW, 6).reason, 'STOP_LOSS');
  assert.equal(S.decideExitBreakout(t(5, { peakPnlPct: 2.9 }), 0.2, B, NOW, 6).exit, false);        // not armed (< +3%)
  assert.equal(S.decideExitBreakout(t(5, { peakPnlPct: 8 }), 5.6, B, NOW, 6).exit, false);          // 2.4 below the peak
  assert.equal(S.decideExitBreakout(t(5, { peakPnlPct: 8 }), 5.5, B, NOW, 6).reason, 'TRAIL_STOP'); // 2.5 below
  assert.equal(S.decideExitBreakout(t(30, { peakPnlPct: 20 }), 17.4, B, NOW, 6).reason, 'TRAIL_STOP');
  assert.equal(S.decideExitBreakout(t(91, { peakPnlPct: 2 }), 1, B, NOW, 6).reason, 'TIME_LIMIT'); // 7 Dec: cap 180 -> 90 min
  assert.equal(S.decideExitBreakout(t(89, { peakPnlPct: 2 }), 1, B, NOW, 6).exit, false);
  assert.equal(S.decideExitBreakout(t(10, { quoteFailures: 6 }), 1, B, NOW, 6).reason, 'QUOTE_FAILED');
  assert.equal(B.sizeSol, 0.05); assert.equal(B.enabled, false); // paused 10 Dec 2026 (kill rule); exits still apply to open trades
});

// ---------- tiers, shield override, tuner, watchdog ----------
test('FRESH sizeTiers: $50k-$80k pools trade 0.02 SOL, $80k+ trade the normal 0.05 SOL; the shield liquidity floor follows the strategy', () => {
  const { Desk } = require('../src/team');
  const desk = new Desk(store.freshState());
  const FR = CONFIG.strategies.fresh;
  assert.equal(FR.minLiquidityUsd, 50000);
  assert.equal(desk.sizeFor('fresh', { liquidityUsd: 60000 }), 0.02);
  assert.equal(desk.sizeFor('fresh', { liquidityUsd: 79999 }), 0.02);
  assert.equal(desk.sizeFor('fresh', { liquidityUsd: 80000 }), 0.05);
  assert.equal(desk.sizeFor('flush', { liquidityUsd: 90000 }), 0.05);
  const m = { liquidityUsd: 60000, h1: 2, h6: 3, pairCreatedAt: NOW - 20 * MIN };
  const base = R.checkRugShield({ market: m, now: NOW }, CONFIG.shield);
  assert.equal(base.pass, false); assert.match(base.reason, /liquidity/);                 // other strategies: still $80k
  const fresh = R.checkRugShield({ market: m, now: NOW }, Object.assign({}, CONFIG.shield, { minLiquidityUsd: FR.shieldMinLiquidityUsd }));
  assert.equal(fresh.pass, true, fresh.reason);
  // every other shield rule is untouched by the override: a 99.9% holder still vetoes a $60k fresh pool
  const rep = { topHolders: [{ address: 'WHALE', pct: 99.9 }, { address: 'b', pct: 0.05 }] };
  const bad = R.checkRugShield({ market: m, now: NOW, report: rep }, Object.assign({}, CONFIG.shield, { minLiquidityUsd: FR.shieldMinLiquidityUsd }));
  assert.equal(bad.pass, false); assert.match(bad.reason, /single non-pool holder/);
  assert.equal(CONFIG.shield.maxSingleNonPoolHolderPct, 20); assert.equal(CONFIG.shield.maxLiqDropPct, 25);
  assert.equal(CONFIG.shield.maxCollapsePct, 30); assert.equal(CONFIG.shield.emergencyLiqDropPct, 40); assert.equal(CONFIG.shield.maxPriceImpactPct, 8);
});

test('TUNER can no longer tighten: ceilings equal the written rules, neverTighten is on, and a losing strategy just holds', () => {
  assert.equal(CONFIG.tuner.neverTighten, true);
  for (const k of ['flush', 'fresh']) {
    for (const kn of CONFIG.tuner.strategyKnobs[k]) {
      assert.equal(kn.max, tuner.getPath(CONFIG.strategies[k], kn.path), `${k}.${kn.path} ceiling = written rule`);
      assert.ok(kn.min <= kn.max);
    }
  }
  const tr = (p) => ({ openedAt: NOW - 5 * 3600e3, closedAt: NOW - 4 * 3600e3, pnlPct: p });
  const d = tuner.decideTuner({ openTrades: [], closedTrades: [tr(-9), tr(-8), tr(-7)] }, NOW, CONFIG.tuner, NOW - 6 * 3600e3);
  assert.equal(d.action, 'hold');
  // the saved flush ceiling values (130k liquidity, 15% drops) are clamped back to the written rules on restart
  const fk = CONFIG.tuner.strategyKnobs.flush;
  const clamped = tuner.applyOverrides({ minLiquidityUsd: 0, minDropPct: 0 }, { minLiquidityUsd: 130000, minDropPct: 15 }, fk);
  assert.equal(clamped.minLiquidityUsd, 80000); assert.equal(clamped.minDropPct, 12);
});

test('trade-flow watchdog: alert after 24 h without a paper buy (from the later of last buy and test start)', () => {
  const { Desk } = require('../src/team');
  const st = store.freshState(); const desk = new Desk(st);
  const t0 = st.test.startedAt;
  assert.equal(desk.tradeFlow(t0 + 23 * 3600e3).alert, false);
  assert.equal(desk.tradeFlow(t0 + 25 * 3600e3).alert, true);
  st.openTrades.push({ id: 'x', mint: 'M', openedAt: t0 + 24 * 3600e3, sizeSol: 0.05 });
  const f = desk.tradeFlow(t0 + 25 * 3600e3);
  assert.equal(f.alert, false); assert.equal(f.tradesLast24h, 1); assert.ok(f.hoursSinceLastBuy <= 1.01);
  st.openTrades.length = 0;
});

// ---------- FRESH scout ----------
const MINT = '6wypr7QfYzmN3aQ7JnCXLgBWCQZDJ2uGGHuw3Kq7pump'; const POOL = '8GhU9seoX3SkwthDMDz9gLnR8tasbsZjfYcMfXZtyUyL';
const acct = (() => { const d = Buffer.alloc(301); Buffer.from(decodeBase58(MINT)).copy(d, 43); Buffer.from(decodeBase58(SOL_MINT)).copy(d, 75); d.fill(7, 107, 139); d.writeBigUInt64LE(4193388282604n, 203); return d.toString('base64'); })();
const ok = (data) => ({ status: 200, ok: true, json: async () => data });

test('FRESH scout: every mint-only profile row is resolved (batches of 30, not the first 30), one GeckoTerminal 5-min page per run, and a young mint on the main watch list is taken over', async () => {
  const fc = CONFIG.strategies.fresh; const now = Date.now();
  // 70 distinct pump mints in the profile list (the first 5 are real-looking base58 so nothing throws)
  const rows = Array.from({ length: 70 }, (_, i) => ({ chainId: 'solana', tokenAddress: `ProfileMint${String(i).padStart(3, '0')}xxxxxxxxxxxxxxxxxxxxxxpump` }));
  rows[40] = { chainId: 'solana', tokenAddress: MINT };      // the graduate sits in the SECOND batch
  const calls = { tokens: [], gt: [] };
  const f = async (url, init) => {
    const u = String(url);
    if (u.includes('geckoterminal')) { calls.gt.push(u); return ok({ data: [{ attributes: { address: 'GTPOOL', name: 'GTC / SOL', pool_created_at: new Date(now - 20 * MIN).toISOString(), reserve_in_usd: '90000' },
      relationships: { base_token: { data: { id: 'solana_GtMint1111111111111111111111111111pump' } }, quote_token: { data: { id: 'solana_' + SOL_MINT } }, dex: { data: { id: 'pumpswap' } } } }] }); }
    if (u.includes('token-profiles/latest')) return ok(rows);
    if (u.includes('token-profiles') || u.includes('token-boosts') || u.includes('latest/dex/search')) return ok(u.includes('search') ? { pairs: [] } : []);
    if (u.includes('mainnet-beta')) {
      const b = JSON.parse(init.body);
      if (b.method === 'getAccountInfo') return ok({ jsonrpc: '2.0', id: 1, result: b.params[0] === POOL ? { value: { owner: fc.lpCheck.pumpSwapProgram, data: [acct, 'base64'] } } : { value: null } });
      if (b.method === 'getTokenSupply') return ok({ jsonrpc: '2.0', id: 1, result: { value: { amount: '0', decimals: 6 } } });
      return ok({ jsonrpc: '2.0', id: 1, result: null });
    }
    if (u.includes('dexscreener.com/tokens/v1/solana/')) {
      calls.tokens.push(u);
      const mints = decodeURIComponent(u.split('/solana/')[1]).split(',');
      return ok(mints.filter((m) => m === MINT).map(() => ({ pairAddress: POOL, dexId: 'pumpswap', baseToken: { address: MINT, symbol: 'KB' }, quoteToken: { address: SOL_MINT }, priceNative: '0.000001', liquidity: { usd: 100000 }, pairCreatedAt: now - 20 * MIN, txns: { h1: { buys: 300, sells: 100 } } })));
    }
    return { status: 404, ok: false, json: async () => ({}) };
  };
  http._resetForTests();
  const { Desk } = require('../src/team');
  const real = globalThis.fetch; globalThis.fetch = f;
  const st = store.freshState();
  const desk = new Desk(st);
  // the main scout already put the graduate on the watch list; its own snapshot says the pair is young => FRESH takes it over
  st.watchlist[MINT] = { mint: MINT, symbol: 'KB', lastSeen: now, firstSeen: now, sources: ['ds-profiles'] };
  st.market[MINT] = { mint: MINT, pairCreatedAt: now - 18 * MIN, liquidityUsd: 100000 };
  // an old coin on the watch list with an old pair must NOT be taken over
  const OLD = 'OldEstablishedMint1111111111111111111pump';
  st.watchlist[OLD] = { mint: OLD, symbol: 'OLD', lastSeen: now, firstSeen: now - 9e9, sources: ['seed'] };
  st.market[OLD] = { mint: OLD, pairCreatedAt: now - 20 * 86400e3, liquidityUsd: 900000 };
  rows.push({ chainId: 'solana', tokenAddress: OLD });
  try {
    await desk.runFreshDiscovery(now);
    assert.equal(st.freshScout.profileRows, 70);                     // 69 unknown + the graduate; the OLD watch-list coin is excluded
    assert.equal(st.freshScout.profileResolved, 70);
    assert.ok(calls.tokens.length >= 3, `expected >= 3 tokens/v1 batches, got ${calls.tokens.length}`);
    assert.ok(calls.tokens.every((u) => decodeURIComponent(u.split('/solana/')[1]).split(',').length <= 30));
    assert.ok(calls.tokens.some((u) => u.includes(MINT)), 'the graduate in the second batch was looked at');
    assert.equal(calls.gt.length, 1); assert.match(calls.gt[0], /trending_pools\?page=1&duration=5m/);
    assert.deepEqual(st.freshScout.gt, { ok: 1, failed: 0, pools: 1 });
    assert.ok(st.freshWatch[MINT], 'graduate added');
    assert.equal(st.watchlist[MINT], undefined, 'and removed from the established watch list');
    assert.ok(st.watchlist[OLD], 'old established coin stays where it is');
    assert.equal(st.freshWatch[OLD], undefined);
    assert.equal(st.freshScout.demoted, 1);
    // next run rotates to page 2; a GT failure is only counted, never thrown
    globalThis.fetch = async (url, init) => (String(url).includes('geckoterminal') ? { status: 429, ok: false, json: async () => ({}) } : f(url, init));
    http._resetForTests();
    await desk.runFreshDiscovery(now + 4 * MIN);
    assert.equal(st.freshScout.gt.failed, 1);
    assert.equal(st.freshGtPage, 2);
    // the main scout does not put a FRESH-held mint back on the watch list
    const before = Object.keys(st.watchlist).length;
    globalThis.fetch = async (url) => (String(url).includes('token-profiles/latest') ? ok(rows.slice(40, 41)) : String(url).includes('token-') || String(url).includes('search') ? ok(String(url).includes('search') ? { pairs: [] } : []) : { status: 404, ok: false, json: async () => ({}) });
    http._resetForTests();
    await desk.runDiscovery();
    assert.equal(st.watchlist[MINT], undefined);
    assert.ok(Object.keys(st.watchlist).length >= before - 1);
  } finally { globalThis.fetch = real; http._resetForTests(); }
});

test('FRESH: a non-"pump" mint is accepted only if its PumpSwap pool is verified on-chain with the LP burned; it trades at otherPoolSizeSol and is pinned', async () => {
  const fc = CONFIG.strategies.fresh; const now = Date.now();
  assert.equal(fc.canonicalPool.allowOtherPumpSwapPools, true);
  const NMINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'; const NPOOL = '8GhU9seoX3SkwthDMDz9gLnR8tasbsZjfYcMfXZtyUyL';
  const mkAcct = () => { const d = Buffer.alloc(301); Buffer.from(decodeBase58(NMINT)).copy(d, 43); Buffer.from(decodeBase58(SOL_MINT)).copy(d, 75); d.fill(7, 107, 139); d.writeBigUInt64LE(4193388282604n, 203); return d.toString('base64'); };
  let lpSupplyLeft = '0'; // LP supply still outstanding (0 = all burned)
  const pairs = [{ chainId: 'solana', pairAddress: NPOOL, dexId: 'pumpswap', pairCreatedAt: now - 30 * MIN, liquidity: { usd: 90000 }, baseToken: { address: NMINT, symbol: 'OTH' }, quoteToken: { address: SOL_MINT, symbol: 'SOL' } }];
  const f = async (url, init) => {
    const u = String(url);
    if (u.includes('geckoterminal')) return { status: 599, ok: false, json: async () => ({}) };
    if (u.includes('token-profiles') || u.includes('token-boosts') || u.includes('latest/dex/search')) return ok(u.includes('search') ? { pairs: pairs } : pairs);
    if (u.includes('mainnet-beta')) {
      const b = JSON.parse(init.body);
      if (b.method === 'getAccountInfo') return ok({ jsonrpc: '2.0', id: 1, result: b.params[0] === NPOOL ? { value: { owner: fc.lpCheck.pumpSwapProgram, data: [mkAcct(), 'base64'] } } : { value: null } });
      if (b.method === 'getTokenSupply') return ok({ jsonrpc: '2.0', id: 1, result: { value: { amount: lpSupplyLeft, decimals: 6 } } });
      return ok({ jsonrpc: '2.0', id: 1, result: null });
    }
    return { status: 404, ok: false, json: async () => ({}) };
  };
  const { Desk } = require('../src/team');
  const real = globalThis.fetch; globalThis.fetch = f;
  try {
    // LP NOT burned (all 4193388282604 units still outstanding) -> rejected
    http._resetForTests(); lpSupplyLeft = '4193388282604';
    const a = store.freshState(); const da = new Desk(a);
    await da.runFreshDiscovery(now);
    assert.deepEqual(Object.keys(a.freshWatch), []); assert.equal(a.freshScout.notGraduate, 1);
    // LP burned -> accepted as kind "other", pinned, sized 0.02
    http._resetForTests(); lpSupplyLeft = '0';
    const b = store.freshState(); const db = new Desk(b);
    await db.runFreshDiscovery(now);
    assert.deepEqual(Object.keys(b.freshWatch), [NMINT]);
    assert.equal(b.freshWatch[NMINT].kind, 'other'); assert.equal(b.freshWatch[NMINT].pool, NPOOL); assert.equal(b.freshWatch[NMINT].pinned, true);
    assert.equal(db.sizeFor('fresh', { liquidityUsd: 200000 }, NMINT), 0.02);
    assert.equal(db.sizeFor('fresh', { liquidityUsd: 200000 }, 'SomeOtherMint'), 0.05);
    // a pool the row does not call PumpSwap is never tried for a non-pump mint
    pairs[0] = Object.assign({}, pairs[0], { dexId: 'meteora' });
    http._resetForTests();
    const c = store.freshState(); const dc = new Desk(c);
    await dc.runFreshDiscovery(now);
    assert.deepEqual(Object.keys(c.freshWatch), []); assert.equal(c.freshScout.notPump, 1);
  } finally { globalThis.fetch = real; http._resetForTests(); }
});
