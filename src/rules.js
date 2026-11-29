'use strict';
/**
 * Pure rule functions (no network, no clock reads, no randomness).
 * Every function takes the CONFIG section it needs, so tests can use made-up data.
 * Each evaluator returns { pass, reason, numbers }.
 */
const MIN = 60 * 1000;
const r2 = (x) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

// ---------- price-history helpers (history = [[tsMs, priceSol], ...] ascending) ----------
function priceNear(history, targetTs, toleranceMs) {
  let best = null; let bestDist = Infinity;
  for (const [ts, p] of history || []) {
    const d = Math.abs(ts - targetTs);
    if (d < bestDist) { bestDist = d; best = p; }
  }
  return bestDist <= toleranceMs ? best : null;
}
function inWindow(history, now, windowMs) {
  return (history || []).filter(([ts]) => ts >= now - windowMs && ts <= now);
}
function windowHigh(history, now, windowMs, current) {
  const w = inWindow(history, now, windowMs).map(([, p]) => p);
  if (isNum(current)) w.push(current);
  return w.length ? Math.max(...w) : null;
}
function windowLow(history, now, windowMs, current) {
  const w = inWindow(history, now, windowMs).map(([, p]) => p);
  if (isNum(current)) w.push(current);
  return w.length ? Math.min(...w) : null;
}
function coverageMin(history, now, windowMs) {
  const w = inWindow(history, now, windowMs);
  if (!w.length) return 0;
  return (now - w[0][0]) / MIN;
}

// ---------- 1. Universe (Trend Analyst) ----------
function checkUniverse(m, cfg, now) {
  if (!m) return { pass: false, reason: 'no market data', numbers: {} };
  const ageDays = isNum(m.pairCreatedAt) ? (now - m.pairCreatedAt) / (24 * 60 * MIN) : null;
  const numbers = { liquidityUsd: r2(m.liquidityUsd), ageDays: r2(ageDays), volume24hUsd: r2(m.volume24h) };
  if (!isNum(m.liquidityUsd)) return { pass: false, reason: 'liquidity missing', numbers };
  if (m.liquidityUsd < cfg.minLiquidityUsd) return { pass: false, reason: `liquidity $${Math.round(m.liquidityUsd)} < $${cfg.minLiquidityUsd}`, numbers };
  if (m.liquidityUsd > cfg.maxLiquidityUsd) return { pass: false, reason: `liquidity $${Math.round(m.liquidityUsd)} > $${cfg.maxLiquidityUsd}`, numbers };
  if (!isNum(ageDays)) return { pass: false, reason: 'pair age missing', numbers };
  if (ageDays < cfg.minAgeDays) return { pass: false, reason: `age ${r2(ageDays)} d < ${cfg.minAgeDays} d`, numbers };
  if (!isNum(m.volume24h) || m.volume24h < cfg.minVolume24hUsd) return { pass: false, reason: `24h volume $${Math.round(m.volume24h || 0)} < $${cfg.minVolume24hUsd}`, numbers };
  return { pass: true, reason: 'universe ok', numbers };
}

// ---------- 2. Strong trend (Trend Analyst) ----------
function checkTrend(m, history, cfg, now) {
  const p3h = priceNear(history, now - cfg.trendLookbackMin * MIN, cfg.lookbackToleranceMin * MIN);
  const numbers = { h24: m.h24, h6: m.h6, price: m.priceNative, price3hAgo: p3h,
    vs3hPct: isNum(p3h) && isNum(m.priceNative) ? r2((m.priceNative / p3h - 1) * 100) : null };
  if (!isNum(m.h24) || !isNum(m.h6)) return { pass: false, reason: 'h24/h6 change missing', numbers };
  if (m.h24 < cfg.minH24Pct) return { pass: false, reason: `h24 ${m.h24}% < +${cfg.minH24Pct}%`, numbers };
  if (m.h6 < cfg.minH6Pct) return { pass: false, reason: `h6 ${m.h6}% < ${cfg.minH6Pct}%`, numbers };
  if (cfg.requireAbovePrice3hAgo) {
    if (!isNum(p3h)) return { pass: false, reason: 'no price sample from 3 h ago yet', numbers };
    if (!(m.priceNative > p3h)) return { pass: false, reason: `price not above 3h-ago price (${numbers.vs3hPct}%)`, numbers };
  }
  return { pass: true, reason: `uptrend: h24 +${m.h24}%, h6 ${m.h6}%, ${numbers.vs3hPct}% vs 3h ago`, numbers };
}

// ---------- 3. Pullback (Pullback & Bounce Detector) ----------
function checkPullback(m, history, cfg, now) {
  const cover = coverageMin(history, now, cfg.highWindowMin * MIN);
  const high = windowHigh(history, now, cfg.highWindowMin * MIN, m.priceNative);
  const pullbackPct = isNum(high) && isNum(m.priceNative) && high > 0 ? (1 - m.priceNative / high) * 100 : null;
  const numbers = { high2h: high, pullbackPct: r2(pullbackPct), h1: m.h1, historyMin: r2(cover) };
  if (cover < cfg.minHistoryForHighMin) return { pass: false, reason: `only ${Math.round(cover)} min of history (< ${cfg.minHistoryForHighMin})`, numbers };
  if (!isNum(pullbackPct)) return { pass: false, reason: 'price missing', numbers };
  if (pullbackPct < cfg.pullbackMinPct) return { pass: false, reason: `pullback ${r2(pullbackPct)}% < ${cfg.pullbackMinPct}%`, numbers };
  if (pullbackPct > cfg.pullbackMaxPct) return { pass: false, reason: `pullback ${r2(pullbackPct)}% > ${cfg.pullbackMaxPct}% (too deep)`, numbers };
  if (!isNum(m.h1)) return { pass: false, reason: 'h1 change missing', numbers };
  if (m.h1 < cfg.h1MinPct || m.h1 > cfg.h1MaxPct) return { pass: false, reason: `h1 ${m.h1}% outside ${cfg.h1MinPct}%..${cfg.h1MaxPct}%`, numbers };
  return { pass: true, reason: `pullback ${r2(pullbackPct)}% from 2h high, h1 ${m.h1}%`, numbers };
}

// ---------- 4. Bounce (Pullback & Bounce Detector) ----------
function checkBounce(m, history, cfg, now) {
  const low15 = windowLow(history, now, cfg.lowWindowMin * MIN, m.priceNative);
  const abovePct = isNum(low15) && low15 > 0 && isNum(m.priceNative) ? (m.priceNative / low15 - 1) * 100 : null;
  const ratio = isNum(m.buys5m) && isNum(m.sells5m) ? (m.sells5m > 0 ? m.buys5m / m.sells5m : (m.buys5m > 0 ? Infinity : 0)) : null;
  const numbers = { m5: m.m5, buys5m: m.buys5m, sells5m: m.sells5m, buySellRatio5m: ratio === Infinity ? 'inf' : r2(ratio), volume5mUsd: r2(m.volume5m), low15m: low15, aboveLow15mPct: r2(abovePct) };
  if (!isNum(m.m5)) return { pass: false, reason: 'm5 change missing', numbers };
  if (m.m5 < cfg.minM5Pct) return { pass: false, reason: `m5 ${m.m5}% < +${cfg.minM5Pct}%`, numbers };
  if (ratio === null) return { pass: false, reason: '5-min txns missing', numbers };
  if (ratio < cfg.minBuySellRatio5m) return { pass: false, reason: `buys/sells ${r2(ratio)}x < ${cfg.minBuySellRatio5m}x`, numbers };
  if (!isNum(m.volume5m) || m.volume5m < cfg.minVolume5mUsd) return { pass: false, reason: `5-min volume $${Math.round(m.volume5m || 0)} < $${cfg.minVolume5mUsd}`, numbers };
  if (!isNum(abovePct)) return { pass: false, reason: '15-min low missing', numbers };
  if (abovePct < cfg.minAboveLow15mPct) return { pass: false, reason: `only ${r2(abovePct)}% above 15-min low (< ${cfg.minAboveLow15mPct}%)`, numbers };
  return { pass: true, reason: `bounce: m5 +${m.m5}%, buys/sells ${numbers.buySellRatio5m}x, +${r2(abovePct)}% off 15-min low`, numbers };
}

// ---------- 5. Hygiene (Risk Manager) ----------
function checkHygiene(mint, coinMemory, openTrades, cfg, now) {
  const mem = (coinMemory && coinMemory[mint]) || {};
  if ((openTrades || []).some((t) => t.mint === mint)) return { pass: false, reason: 'already holding this coin', numbers: {} };
  if (mem.lastTradeAt && now - mem.lastTradeAt < cfg.retradeCooldownHours * 60 * MIN) {
    return { pass: false, reason: `traded ${r2((now - mem.lastTradeAt) / (60 * MIN))} h ago (< ${cfg.retradeCooldownHours} h)`, numbers: {} };
  }
  if (mem.stopLossAt && now - mem.stopLossAt < cfg.stopLossCooldownDays * 24 * 60 * MIN) {
    return { pass: false, reason: `stop loss on this coin ${r2((now - mem.stopLossAt) / (24 * 60 * MIN))} d ago (< ${cfg.stopLossCooldownDays} d)`, numbers: {} };
  }
  return { pass: true, reason: 'hygiene ok', numbers: {} };
}

// ---------- 6. Account risk limits (Risk Manager) ----------
// risk = { balanceSol, openTrades, dayPnlSol, cooldownUntil }
function checkRiskLimits(risk, cfgRisk, tradeSizeSol, now) {
  const open = risk.openTrades.length;
  const inTrades = risk.openTrades.reduce((s, t) => s + (t.sizeSol || 0), 0);
  const numbers = { balanceSol: r4(risk.balanceSol), open, solInTrades: r4(inTrades), dayPnlSol: r4(risk.dayPnlSol) };
  if (risk.balanceSol < cfgRisk.reviewBalanceSol) return { pass: false, reason: `REVIEW NEEDED: balance ${r4(risk.balanceSol)} SOL < ${cfgRisk.reviewBalanceSol} SOL`, numbers };
  if (risk.dayPnlSol <= cfgRisk.dailyLossLimitSol) return { pass: false, reason: `daily loss limit hit (${r4(risk.dayPnlSol)} SOL <= ${cfgRisk.dailyLossLimitSol})`, numbers };
  if (risk.cooldownUntil && now < risk.cooldownUntil) return { pass: false, reason: `loss-streak pause until ${new Date(risk.cooldownUntil).toISOString()}`, numbers };
  if (open >= cfgRisk.maxOpenTrades) return { pass: false, reason: `${open} trades open (max ${cfgRisk.maxOpenTrades})`, numbers };
  if (inTrades + tradeSizeSol > cfgRisk.maxSolInTrades + 1e-9) return { pass: false, reason: `would put ${r4(inTrades + tradeSizeSol)} SOL in trades (max ${cfgRisk.maxSolInTrades})`, numbers };
  return { pass: true, reason: 'risk limits ok', numbers };
}
function r4(x) { return isNum(x) ? Math.round(x * 10000) / 10000 : x; }

// ---------- 7. Safety (Safety Officer, RugCheck report) ----------
function checkSafety(report, cfg) {
  if (!report || typeof report !== 'object') return { pass: false, reason: 'RugCheck report missing', numbers: {} };
  const holders = Array.isArray(report.topHolders) ? report.topHolders : null;
  const top10 = holders ? holders.slice(0, 10).reduce((s, h) => s + (Number(h.pct) || 0), 0) : null;
  const numbers = { mintAuthority: report.mintAuthority || null, freezeAuthority: report.freezeAuthority || null, rugged: Boolean(report.rugged), top10HolderPct: r2(top10), rugcheckScore: report.score_normalised ?? report.score ?? null };
  if (cfg.requireMintRevoked && report.mintAuthority) return { pass: false, reason: 'mint authority NOT revoked', numbers };
  if (cfg.requireFreezeRevoked && report.freezeAuthority) return { pass: false, reason: 'freeze authority NOT revoked', numbers };
  if (cfg.rejectRugged && report.rugged) return { pass: false, reason: 'RugCheck flags token as RUGGED', numbers };
  if (top10 === null) return { pass: false, reason: 'top holder data missing', numbers };
  if (top10 > cfg.maxTop10HolderPct) return { pass: false, reason: `top 10 holders own ${r2(top10)}% (> ${cfg.maxTop10HolderPct}%)`, numbers };
  return { pass: true, reason: `authorities revoked, not rugged, top10 ${r2(top10)}%`, numbers };
}

// ---------- 8. Cost (Cost Checker, Jupiter quotes) ----------
// buyInLamports -> tokens (buy quote) -> sellOutLamports (sell quote of those tokens)
function checkCost(buyInLamports, sellOutLamports, cfgCost, feeSolPerSwap) {
  if (!isNum(sellOutLamports) || !isNum(buyInLamports) || buyInLamports <= 0) return { pass: false, reason: 'quote missing', numbers: {} };
  const quoteRoundTripPct = (1 - sellOutLamports / buyInLamports) * 100;
  const allInPct = (1 - (sellOutLamports / 1e9 - 2 * feeSolPerSwap) / (buyInLamports / 1e9)) * 100;
  const gated = cfgCost.includeNetworkFeesInRoundTrip ? allInPct : quoteRoundTripPct;
  const numbers = { roundTripCostPct: r2(quoteRoundTripPct), allInCostPct: r2(allInPct) };
  if (gated > cfgCost.maxRoundTripPct) return { pass: false, reason: `round trip costs ${r2(gated)}% (> ${cfgCost.maxRoundTripPct}%)`, numbers };
  return { pass: true, reason: `round trip ${r2(quoteRoundTripPct)}% (all-in with fees ${r2(allInPct)}%)`, numbers };
}

// ---------- After-cost P&L ----------
function afterCostPnl(sellOutSol, sizeSol, feeSolPerSwap) {
  const pnlSol = sellOutSol - 2 * feeSolPerSwap - sizeSol;
  return { pnlSol, pnlPct: (pnlSol / sizeSol) * 100 };
}

// ---------- Exit rules (Exit Monitor) ----------
// trade = { openedAt, peakPnlPct, quoteFailures }, pnlPct = current after-cost P&L (or null if no fresh quote)
function decideExit(trade, pnlPct, cfg, now) {
  const heldMin = (now - trade.openedAt) / MIN;
  if ((trade.quoteFailures || 0) >= cfg.maxQuoteFailures) return { exit: true, reason: 'QUOTE_FAILED', note: `${trade.quoteFailures} sell quotes failed in a row – closing at last good quote` };
  if (!isNum(pnlPct)) return { exit: false, reason: null };
  const peak = Math.max(trade.peakPnlPct ?? -Infinity, pnlPct);
  if (pnlPct >= cfg.takeProfitPct) return { exit: true, reason: 'TAKE_PROFIT', note: `P&L ${r2(pnlPct)}% >= +${cfg.takeProfitPct}%` };
  if (pnlPct <= cfg.stopLossPct) return { exit: true, reason: 'STOP_LOSS', note: `P&L ${r2(pnlPct)}% <= ${cfg.stopLossPct}%` };
  if (peak >= cfg.lockArmPct && pnlPct <= cfg.lockFloorPct) return { exit: true, reason: 'PROFIT_LOCK', note: `peak ${r2(peak)}% >= +${cfg.lockArmPct}%, now ${r2(pnlPct)}% <= +${cfg.lockFloorPct}%` };
  if (heldMin >= cfg.maxHoldMin) return { exit: true, reason: 'TIME_LIMIT', note: `held ${r2(heldMin)} min >= ${cfg.maxHoldMin} min` };
  if (heldMin >= cfg.bounceCheckMin && pnlPct < cfg.bounceMinPct) return { exit: true, reason: 'BOUNCE_FAILED', note: `held ${r2(heldMin)} min, P&L ${r2(pnlPct)}% < +${cfg.bounceMinPct}%` };
  return { exit: false, reason: null };
}

// ---------- Chief decision ----------
// reports: [{ agent, decision: 'approve'|'veto', reason }], required: ['TREND', ...]
function chiefDecide(reports, required) {
  const byAgent = new Map();
  for (const r of reports || []) byAgent.set(r.agent, r);
  const vetoes = (reports || []).filter((r) => r.decision === 'veto');
  if (vetoes.length) {
    return { decision: 'veto', reason: `${vetoes[0].agent} vetoed: ${vetoes[0].reason}`, approvedBy: (reports || []).filter((r) => r.decision === 'approve').map((r) => r.agent), vetoedBy: vetoes.map((v) => v.agent) };
  }
  const missing = required.filter((a) => !byAgent.has(a) || byAgent.get(a).decision !== 'approve');
  if (missing.length) {
    return { decision: 'veto', reason: `no approval from ${missing.join(', ')}`, approvedBy: (reports || []).filter((r) => r.decision === 'approve').map((r) => r.agent), vetoedBy: [] };
  }
  return { decision: 'approve', reason: `all ${required.length} required agents approved`, approvedBy: required.slice(), vetoedBy: [] };
}

module.exports = {
  priceNear, windowHigh, windowLow, coverageMin,
  checkUniverse, checkTrend, checkPullback, checkBounce, checkHygiene, checkRiskLimits,
  checkSafety, checkCost, afterCostPnl, decideExit, chiefDecide, r2, r4
};
