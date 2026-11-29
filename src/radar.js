'use strict';
/**
 * Radar feed for the dashboard — pure, read-only functions. Nothing here changes
 * state or trades; it only reports how far each watched coin got through the
 * same buy rules the agents use (universe → trend → pullback → bounce).
 */
const { CONFIG } = require('./config');
const R = require('./rules');

const STAGES = ['WATCHED', 'UNIVERSE', 'TREND', 'PULLBACK', 'BOUNCE', 'OPEN'];
const MIN = 60 * 1000;

function downsample(points, n) {
  if (!Array.isArray(points) || points.length <= n) return points || [];
  const out = [];
  const step = (points.length - 1) / (n - 1);
  for (let i = 0; i < n; i++) out.push(points[Math.round(i * step)]);
  return out;
}

function coinStage(m, history, now, cfg) {
  if (!m || m.stale) return { stage: 0, blocker: m && m.stale ? 'no SOL pair price right now' : 'waiting for market data' };
  const u = R.checkUniverse(m, cfg, now);
  if (!u.pass) return { stage: 0, blocker: u.reason };
  const t = R.checkTrend(m, history, cfg, now);
  if (!t.pass) return { stage: 1, blocker: t.reason };
  const p = R.checkPullback(m, history, cfg, now);
  const b = p.pass ? R.checkBounce(m, history, cfg, now) : { pass: false, reason: p.reason, numbers: p.numbers };
  if (p.pass && b.pass) return { stage: 4, blocker: 'passed pullback+bounce – Risk, Safety and Cost check next', pullbackPct: p.numbers.pullbackPct, strategy: 'pullback' };
  const mo = R.checkMomentum(m, history, cfg, now);
  if (mo.pass) return { stage: 4, blocker: mo.reason + ' – Risk, Safety and Cost check next', pullbackPct: mo.numbers.pullbackPct, strategy: 'momentum' };
  if (!p.pass) return { stage: 2, blocker: p.reason, pullbackPct: p.numbers.pullbackPct };
  return { stage: 3, blocker: b.reason, pullbackPct: p.numbers.pullbackPct };
}

function buildRadar(state, now = Date.now(), cfg = CONFIG.entry) {
  const open = new Map((state.openTrades || []).map((t) => [t.mint, t]));
  const coins = [];
  for (const [mint, w] of Object.entries(state.watchlist || {})) {
    const m = (state.market || {})[mint];
    const h = (state.history || {})[mint] || [];
    let st;
    try { st = coinStage(m, h, now, cfg); } catch (e) { st = { stage: 0, blocker: 'check failed: ' + e.message }; }
    const chartStage = st.stage;
    const t = open.get(mint);
    if (t) st = { stage: 5, blocker: `open paper trade (${R.r2(t.pnlPct)}% now)`, pullbackPct: st.pullbackPct, strategy: t.strategy || (t.entry && t.entry.strategy) || st.strategy || 'pullback' };
    const recent = h.filter((x) => x[0] >= now - 120 * MIN);
    coins.push({
      mint,
      symbol: (m && m.symbol) || w.symbol || mint.slice(0, 4),
      stage: st.stage,
      stageName: STAGES[st.stage],
      chartStage,
      blocker: st.blocker,
      pullbackPct: st.pullbackPct ?? null,
      strategy: st.strategy || (st.stage === 5 ? (t.strategy || (t.entry && t.entry.strategy) || 'pullback') : null),
      priceUsd: m ? m.priceUsd : null,
      liquidityUsd: m ? m.liquidityUsd : null,
      volume24h: m ? m.volume24h : null,
      m5: m ? m.m5 : null, h1: m ? m.h1 : null, h6: m ? m.h6 : null, h24: m ? m.h24 : null,
      buys5m: m ? m.buys5m : null, sells5m: m ? m.sells5m : null,
      ageDays: m && m.pairCreatedAt ? R.r2((now - m.pairCreatedAt) / (1440 * MIN)) : null,
      sources: w.sources || [],
      spark: downsample(recent.map((x) => x[1]), 32)
    });
  }
  coins.sort((a, b) => b.stage - a.stage || (b.liquidityUsd || 0) - (a.liquidityUsd || 0));
  // funnel: how many coins pass each chart rule right now; OPEN = open paper trades
  const funnel = STAGES.map((name, i) => ({ name, count: i === 5 ? coins.filter((c) => c.stage === 5).length : coins.filter((c) => c.chartStage >= i).length }));

  // P&L path of each open trade from the desk's own 1-min price samples (price move vs entry, before costs)
  const openPaths = {};
  for (const t of state.openTrades || []) {
    const entry = t.entry && t.entry.priceNative;
    const h = ((state.history || {})[t.mint] || []).filter((x) => x[0] >= t.openedAt);
    openPaths[t.id] = entry > 0 ? downsample(h.map((x) => [x[0], R.r2((x[1] / entry - 1) * 100)]), 60) : [];
  }
  // additive: what each test strategy saw on the last scan (signals, universe sizes, passing coins)
  return { at: new Date(now).toISOString(), stages: STAGES, funnel, coins, openPaths, rules: cfg, strategyScan: state.lastScan || null, freshWatch: Object.keys(state.freshWatch || {}).length };
}

function slimTrades(trades, limit = 300) {
  return (trades || []).slice(-limit).map((t) => ({
    id: t.id, coin: t.symbol, mint: t.mint,
    openedAt: new Date(t.openedAt).toISOString(), closedAt: new Date(t.closedAt).toISOString(),
    minutesHeld: R.r2((t.closedAt - t.openedAt) / MIN),
    sizeSol: t.sizeSol, pnlSol: R.r4(t.pnlSol), pnlPct: R.r2(t.pnlPct), peakPnlPct: R.r2(t.peakPnlPct),
    exitReason: t.exitReason, exitNote: t.exitNote, strategy: t.strategy || (t.entry && t.entry.strategy) || 'pullback',
    legacy: Boolean(t.legacy), partials: (t.partials || []).length
  }));
}

module.exports = { buildRadar, slimTrades, coinStage, STAGES };
