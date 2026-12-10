'use strict';
// 7 Dec 2026 (t45u): quote guard, breakout confirmation / no-progress / 90-min cap, FRESH runner trail, flush off,
// open trades carried over a new window. Offline: fetch is stubbed. PAPER ONLY.
const os = require('os');
const path = require('path');
const fs = require('fs');
process.env.STATE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'smd-exits-')), 'state.json');

const test = require('node:test');
const assert = require('node:assert/strict');
const { CONFIG } = require('../src/config');
const S = require('../src/strategies');
const store = require('../src/store');
const http = require('../src/http');

const MIN = 60000;
const NOW = Date.UTC(2026, 11, 7, 17, 0, 0);
const QG = CONFIG.quoteGuard;
const B = CONFIG.strategies.breakout;
const FR = CONFIG.strategies.fresh;

// ---------- QUOTE GUARD (pure) ----------
test('quote guard config: 30% below DexScreener, 60 s hold, 10 s retries, enabled', () => {
  assert.equal(QG.enabled, true); assert.equal(QG.maxBelowDsPct, 30); assert.equal(QG.holdMs, 60000);
  assert.equal(QG.retryEveryMs, 10000); assert.equal(CONFIG.schedule.markEveryMs, 10000); // the mark tick is the retry interval
});

test('dsImpliedSol scales the entry by the DexScreener price and the share of tokens still held', () => {
  const t = { sizeSol: 0.05, tokensRaw: '1000', entry: { priceNative: 2 } };
  assert.ok(Math.abs(S.dsImpliedSol(t, 2, '1000') - 0.05) < 1e-12);
  assert.ok(Math.abs(S.dsImpliedSol(t, 3, '500') - 0.0375) < 1e-12);
  assert.equal(S.dsImpliedSol({ sizeSol: 0.05, tokensRaw: '1000', entry: {} }, 2, '1000'), null);
  assert.equal(S.dsImpliedSol(t, null, '1000'), null);
});

test('quote guard: a quote > 30% below DexScreener is held, retried, cleared when back in line', () => {
  const t = {};
  const o = (quoteSol, now, extra = {}) => Object.assign({ quoteSol, dsSol: 0.05, dsPrice: 1, dsLiq: 500000, shockExit: false, now }, extra);
  assert.equal(S.quoteGuardStep(t, o(0.036, NOW), QG).action, 'ok');           // -28%: normal
  assert.equal(t.quoteGuard, undefined);
  const a = S.quoteGuardStep(t, o(0.004, NOW), QG);                              // -92% (ACR-style)
  assert.equal(a.action, 'hold'); assert.equal(a.event, 'start'); assert.ok(t.quoteGuard);
  assert.equal(S.quoteGuardStep(t, o(0.004, NOW + 10000), QG).action, 'hold');   // retry 10 s later, still inside 60 s
  const c = S.quoteGuardStep(t, o(0.049, NOW + 20000), QG);                      // quote recovers
  assert.equal(c.action, 'ok'); assert.equal(c.event, 'cleared'); assert.equal(t.quoteGuard, undefined);
});

test('quote guard: past 60 s with healthy DexScreener it keeps holding (no sell into a fake price); timeout accepts without ban', () => {
  const t = {};
  const o = (now, extra = {}) => Object.assign({ quoteSol: 0.004, dsSol: 0.05, dsPrice: 1, dsLiq: 500000, shockExit: false, now }, extra);
  S.quoteGuardStep(t, o(NOW), QG);
  const u = S.quoteGuardStep(t, o(NOW + 61000), QG);
  assert.equal(u.action, 'hold'); assert.equal(u.event, 'unconfirmed');
  assert.equal(S.quoteGuardStep(t, o(NOW + 71000), QG).event, null);            // logged once
  const to = S.quoteGuardStep(t, o(NOW + QG.maxGuardMs + 1000), QG);
  assert.equal(to.action, 'accept'); assert.equal(to.event, 'timeout');
  assert.equal(S.quoteGuardStep(t, o(NOW + QG.maxGuardMs + 11000), QG).action, 'accept');
});

test('quote guard: confirmed after 60 s by a DexScreener liquidity drop, price drop or LIQ_SHOCK = real rug; not before 60 s', () => {
  const run = (extra) => {
    const t = {};
    S.quoteGuardStep(t, { quoteSol: 0.004, dsSol: 0.05, dsPrice: 1, dsLiq: 500000, now: NOW }, QG);
    const early = S.quoteGuardStep(t, Object.assign({ quoteSol: 0.004, dsSol: 0.05, dsPrice: 1, dsLiq: 500000, now: NOW + 30000 }, extra), QG);
    assert.equal(early.action, 'hold'); // never exits inside the 60 s window
    return S.quoteGuardStep(t, Object.assign({ quoteSol: 0.004, dsSol: 0.05, dsPrice: 1, dsLiq: 500000, now: NOW + 61000 }, extra), QG);
  };
  assert.equal(run({ dsLiq: 200000 }).action, 'confirm');      // liquidity -60%
  assert.equal(run({ dsPrice: 0.5 }).action, 'confirm');       // DexScreener price -50% (dsSol held at 0.05 to keep it suspect)
  assert.equal(run({ shockExit: true }).action, 'confirm');    // LIQ_SHOCK
  assert.equal(run({ dsLiq: 450000 }).action, 'hold');         // -10% liquidity is not a confirmation
});

test('quote guard: no DexScreener price (stale / missing) -> no guard, the quote is used as before; disabled -> no guard', () => {
  const t = {};
  assert.equal(S.quoteGuardStep(t, { quoteSol: 0.004, dsSol: null, now: NOW }, QG).action, 'ok');
  assert.equal(S.quoteGuardStep(t, { quoteSol: 0.004, dsSol: 0.05, now: NOW }, Object.assign({}, QG, { enabled: false })).action, 'ok');
});

// ---------- QUOTE GUARD in the desk (runMark) ----------
function deskWith(quote) {
  http._resetForTests();
  const { Desk } = require('../src/team');
  const state = store.freshState();
  const desk = new Desk(state);
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const amt = Number(/amount=(\d+)/.exec(u)[1]);
    return { status: 200, ok: true, json: async () => ({ outAmount: String(Math.floor(quote.sol * 1e9 * (amt / 1000000))) }) };
  };
  const mint = 'GuardMint1';
  const now = Date.now();
  state.market[mint] = { mint, symbol: 'ACRX', priceNative: 1, liquidityUsd: 500000, pairAddress: 'Pool-G' };
  state.openTrades.push({ id: 'T-guard', mint, symbol: 'ACRX', strategy: 'breakout', openedAt: now - 5 * MIN, sizeSol: 0.05, buyFeeSol: 0.0001,
    tokensRaw: '1000000', tokensLeftRaw: '1000000', restCostSol: 0.05, partials: [], realisedSol: 0, entry: { priceNative: 1, liquidityUsd: 500000, strategy: 'breakout' },
    lastQuoteSol: 0.0498, lastQuoteAt: now - 20000, lastMarkQuoteAt: now - 20000, pnlSol: -0.0004, pnlPct: -0.8, peakPnlPct: 0, quoteFailures: 0, approvedBy: [] });
  return { desk, state, mint, restore: () => { globalThis.fetch = real; } };
}

test('desk: an ACR-style -92% quote on a healthy pool does not exit; it is retried and the trade survives when the quote recovers', async () => {
  const q = { sol: 0.004 };
  const { desk, state, restore } = deskWith(q);
  try {
    await desk.runMark();
    assert.equal(state.openTrades.length, 1, 'no exit on a suspect quote');
    const t = state.openTrades[0];
    assert.ok(t.quoteGuard); assert.ok(Math.abs(t.pnlPct - (-0.8)) < 1e-9, 'mark keeps the last good quote');
    assert.equal(desk.needsFastMark(t), true);
    assert.equal(state.quoteGuard.start, 1);
    assert.ok(state.chat.some((m) => /QUOTE_GUARD ACRX: quote .* below the DexScreener-implied/.test(m.text)));
    t.quoteGuard.since -= 61000; // 61 s later, DexScreener still healthy
    await desk.runMark();
    assert.equal(state.openTrades.length, 1); assert.equal(state.quoteGuard.unconfirmed, 1);
    q.sol = 0.0505; // quote back in line
    await desk.runMark();
    assert.equal(state.openTrades.length, 1); assert.equal(state.openTrades[0].quoteGuard, undefined); assert.equal(state.quoteGuard.cleared, 1);
    assert.ok(state.openTrades[0].pnlPct > 0);
    const st = desk.status();
    assert.equal(st.quoteGuard.cleared, 1); assert.equal(st.quoteGuard.config.maxBelowDsPct, 30);
  } finally { restore(); }
});

test('desk: a confirmed drop (DexScreener liquidity collapses) exits after 60 s and the rug ban applies', async () => {
  const q = { sol: 0.004 };
  const { desk, state, mint, restore } = deskWith(q);
  try {
    await desk.runMark();
    const t = state.openTrades[0]; t.quoteGuard.since -= 61000;
    state.market[mint].liquidityUsd = 100000; // -80%: DexScreener confirms
    await desk.runMark();
    assert.equal(state.openTrades.length, 0);
    const c = state.closedTrades[state.closedTrades.length - 1];
    assert.ok(c.pnlPct < -90); assert.equal(state.quoteGuard.confirmed, 1);
    assert.ok(state.rugBans && state.rugBans.mints[mint], 'real rug -> mint banned');
  } finally { restore(); }
});

test('desk: an exit on a still-suspect quote after the guard times out does NOT set a rug ban', async () => {
  const q = { sol: 0.004 };
  const { desk, state, mint, restore } = deskWith(q);
  try {
    await desk.runMark();
    state.openTrades[0].quoteGuard.since -= QG.maxGuardMs + 1000;
    await desk.runMark();
    assert.equal(state.openTrades.length, 0); // accepted -> STOP_LOSS on the quote
    assert.equal(state.quoteGuard.timeout, 1);
    assert.ok(!(state.rugBans && state.rugBans.mints && state.rugBans.mints[mint]), 'no mint ban');
    assert.ok(!(state.rugBans && state.rugBans.symbols && state.rugBans.symbols.ACRX), 'no ticker ban');
    assert.ok(state.chat.some((m) => /No rug ban for ACRX/.test(m.text)));
  } finally { restore(); }
});

test('desk: a normal -4% quote (not suspect) still hits the breakout stop immediately', async () => {
  const q = { sol: 0.048 };
  const { desk, state, restore } = deskWith(q);
  try {
    await desk.runMark();
    assert.equal(state.openTrades.length, 0);
    assert.equal(state.closedTrades[state.closedTrades.length - 1].exitReason, 'STOP_LOSS');
    assert.equal((state.quoteGuard || { start: 0 }).start, 0);
  } finally { restore(); }
});

// ---------- BREAKOUT ----------
test('breakout config: no-progress 25 min / +1.5%, max hold 90, 5-min confirmation candle, stop -3% and trail kept', () => {
  assert.equal(B.noProgressMin, 25); assert.equal(B.noProgressPeakPct, 1.5); assert.equal(B.maxHoldMin, 90);
  assert.equal(B.confirmCandleMin, 5); assert.equal(B.stopLossPct, -3); assert.equal(B.lockArmPct, 3); assert.equal(B.trailPoints, 2.5);
});

test('breakout exits: NO_PROGRESS at 25 min when the peak never reached +1.5%; a trade that did keeps running', () => {
  const t = (heldMin, extra = {}) => ({ openedAt: NOW - heldMin * MIN, quoteFailures: 0, ...extra });
  assert.equal(S.decideExitBreakout(t(24, { peakPnlPct: 0.74 }), -0.5, B, NOW, 6).exit, false);
  assert.equal(S.decideExitBreakout(t(25, { peakPnlPct: 0.74 }), -0.5, B, NOW, 6).reason, 'NO_PROGRESS'); // Fartcoin-like
  assert.equal(S.decideExitBreakout(t(25, { peakPnlPct: 1.6 }), 0.5, B, NOW, 6).exit, false);
  assert.equal(S.decideExitBreakout(t(40, { peakPnlPct: 4.15 }), 2.09, B, NOW, 6).exit, false); // CRIME now: 2.06 below a 4.15 peak
  assert.equal(S.decideExitBreakout(t(90, { peakPnlPct: 4.15 }), 2.09, B, NOW, 6).reason, 'TIME_LIMIT');
});

test('breakout confirmation: a break arms; the next completed 5-min candle must close above the level', () => {
  const cMs = 5 * MIN;
  const t0 = Math.floor(NOW / cMs) * cMs + 2 * MIN; // break at hh:02 -> break candle ends hh:05, confirmation candle hh:05-hh:10
  const res = { pass: true, stage: 'signal', reason: 'breakout: +0.8% over the 120-min high on 7x volume', numbers: { priorHigh: 1.0 } };
  const a = S.stepBreakoutConfirm(null, res, [], t0, B);
  assert.equal(a.event, 'armed'); assert.equal(a.signal, null);
  assert.ok(Math.abs(a.pending.level - 1.003) < 1e-12);
  assert.equal(a.pending.confirmAt, Math.floor(NOW / cMs) * cMs + 10 * MIN);
  const notYet = { pass: false, stage: 'setup', reason: 'x', numbers: {} };
  assert.equal(S.stepBreakoutConfirm(a.pending, notYet, [], a.pending.confirmAt - MIN, B).event, null); // waiting
  const hUp = [[a.pending.confirmAt - 3 * MIN, 1.002], [a.pending.confirmAt - 30000, 1.006], [a.pending.confirmAt + 30000, 0.9]];
  const ok = S.stepBreakoutConfirm(a.pending, notYet, hUp, a.pending.confirmAt + MIN, B);
  assert.equal(ok.event, 'confirmed'); assert.equal(ok.signal.pass, true); assert.match(ok.signal.reason, /breakout confirmed/);
  const hDown = [[a.pending.confirmAt - 30000, 1.001]];
  const bad = S.stepBreakoutConfirm(a.pending, notYet, hDown, a.pending.confirmAt + MIN, B);
  assert.equal(bad.event, 'failed'); assert.equal(bad.signal, null); assert.equal(bad.pending, null);
  assert.equal(S.stepBreakoutConfirm(a.pending, notYet, [], a.pending.confirmAt + cMs, B).event, 'expired');
  assert.equal(S.stepBreakoutConfirm(a.pending, { pass: false, stage: 'universe', reason: 'liquidity', numbers: {} }, hUp, a.pending.confirmAt + MIN, B).event, 'dropped');
  // confirmCandleMin off -> the old immediate signal
  assert.equal(S.stepBreakoutConfirm(null, res, [], t0, Object.assign({}, B, { confirmCandleMin: 0 })).signal, res);
});

// ---------- FRESH runner exits ----------
test('fresh runner: after the partial the rest trails 10 points, 18 points once its peak is >= +30%, and has no time cap', () => {
  assert.equal(FR.partialAtPct, 15); assert.equal(FR.stopLossPct, -10); assert.equal(FR.runnerArmLegPct, 30); assert.equal(FR.runnerTrailPoints, 18);
  const t = (heldMin, extra = {}) => ({ openedAt: NOW - heldMin * MIN, quoteFailures: 0, sizeSol: 0.05, partials: [{ sol: 0.0287 }], ...extra });
  assert.equal(S.decideExitFresh(t(20, { legPeakPct: 25 }), 10, 15, FR, NOW, 6).reason, 'TRAIL_STOP');        // 10 off a +25% peak
  assert.equal(S.decideExitFresh(t(20, { legPeakPct: 51 }), 25, 41, FR, NOW, 6).exit, false);               // 10 off a +51% peak: runner keeps it
  assert.equal(S.decideExitFresh(t(20, { legPeakPct: 51 }), 20, 33, FR, NOW, 6).reason, 'TRAIL_STOP');      // 18 off
  assert.equal(S.decideExitFresh(t(20, { legPeakPct: 116 }), 50, 98.5, FR, NOW, 6).exit, false);           // Warren-like, 17.5 off
  assert.equal(S.decideExitFresh(t(200, { legPeakPct: 60, peakPnlPct: 40 }), 25, 50, FR, NOW, 6).exit, false); // no clock after the partial
  assert.equal(S.decideExitFresh(t(20, { legPeakPct: 5 }), -6, -10, FR, NOW, 6).reason, 'STOP_LOSS');
});

test('fresh no-progress: peak < +3% after 30 min exits (UBF #1 would have left at 30 min, not 45); a +3% peak keeps the old rules', () => {
  const t = (heldMin, extra = {}) => ({ openedAt: NOW - heldMin * MIN, quoteFailures: 0, sizeSol: 0.05, ...extra });
  assert.equal(S.decideExitFresh(t(29, { peakPnlPct: -1 }), -1, null, FR, NOW, 6).exit, false);
  assert.equal(S.decideExitFresh(t(30, { peakPnlPct: -1 }), -1, null, FR, NOW, 6).reason, 'NO_PROGRESS');
  assert.equal(S.decideExitFresh(t(30, { peakPnlPct: 3.5 }), 2, null, FR, NOW, 6).exit, false);
  assert.equal(S.decideExitFresh(t(46, { peakPnlPct: 21.16 }), 21.16, null, FR, NOW, 6).exit, false); // QI #2 at 45 min: trails, no hard exit
});

// ---------- FLUSH off, TUNER skips it ----------
test('flush is disabled and the TUNER neither loosens nor tightens a disabled strategy', () => {
  assert.equal(CONFIG.strategies.flush.enabled, false);
  assert.deepEqual(CONFIG.test.strategies, ['fresh', 'breakout']);
  const { Desk } = require('../src/team');
  const state = store.freshState();
  const desk = new Desk(state);
  const before = JSON.stringify(CONFIG.strategies.flush);
  state.tuner.byStrategy.flush = { overrides: {}, lastRunAt: null, lastAction: 'loosen' };
  state.test.strategies = ['flush', 'fresh', 'breakout']; // even if an old window still lists it
  for (let i = 0; i < 10; i++) desk.runTuner(state.test.startedAt + (4 + i) * 60 * MIN);
  assert.equal(JSON.stringify(CONFIG.strategies.flush), before);
  assert.equal(state.tuner.byStrategy.flush.lastAction, 'disabled');
  assert.ok(!state.chat.some((m) => /\[flush\] (Loosened|Wanted to loosen)/.test(m.text)));
});

// ---------- new window: open trades keep their own strategy exits ----------
test('a new test window does not turn open trades into legacy trades (they finish under their strategy exits)', () => {
  const { Desk } = require('../src/team');
  const state = store.freshState();
  const desk = new Desk(state);
  const open = { id: 'T-crime', mint: 'CrimeMint', symbol: 'CRIME', strategy: 'breakout', openedAt: Date.now() - 38 * MIN, sizeSol: 0.05, peakPnlPct: 4.15, quoteFailures: 0, partials: [] };
  const closed = { id: 'T-old', mint: 'OldMint', symbol: 'OLD', strategy: 'breakout', openedAt: Date.now() - 300 * MIN, closedAt: Date.now() - 100 * MIN, pnlPct: -1 };
  state.openTrades.push(open); state.closedTrades.push(closed);
  state.test.id = 'flow-2026-12-06';
  desk.startTest(Date.now());
  assert.equal(state.closedTrades[0].legacy, true);
  assert.equal(state.openTrades[0].legacy, undefined);
  assert.equal(state.openTrades[0].carriedOver, 'flow-2026-12-06');
  assert.equal(desk.decideExitFor(state.openTrades[0], 2.09, null, Date.now()).exit, false); // breakout rules, not the legacy pullback exits
  assert.equal(S.inTest(state.openTrades[0], state.test), false); // not counted in the new window
});

test('breakout is paused (10 Dec 2026 kill rule); fresh stays on, rug shield untouched, exits kept for open trades', () => {
  assert.equal(CONFIG.strategies.breakout.enabled, false);
  assert.equal(CONFIG.strategies.fresh.enabled, true);
  assert.equal(CONFIG.strategies.flush.enabled, false);
  assert.equal(S.decideExitBreakout({ openedAt: NOW - 5 * MIN, quoteFailures: 0 }, -3.1, B, NOW, 6).reason, 'STOP_LOSS');
});
