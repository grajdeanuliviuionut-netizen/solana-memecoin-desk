'use strict';
/**
 * The 7-day strategy test: pure rule functions for FLUSH REBOUND, BIG-COIN RANGE and FRESH POOLS,
 * their exits, and per-strategy accounting helpers. No network, no clock reads, no randomness.
 * Every evaluator returns { pass, reason, numbers } like rules.js.
 * PAPER ONLY: nothing here signs, swaps or touches a wallet.
 */
const { r2, r4, windowHigh, windowLow, coverageMin } = require('./rules');

const MIN = 60 * 1000;
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const ratioOf = (b, s) => (isNum(b) && isNum(s) ? (s > 0 ? b / s : (b > 0 ? Infinity : 0)) : null);
const showRatio = (x) => (x === Infinity ? 'inf' : r2(x));
const TEST_STRATEGIES = ['pullback', 'flush', 'range', 'fresh', 'breakout'];

function strategyOf(t) { return (t && (t.strategy || (t.entry && t.entry.strategy))) || 'pullback'; }

// ---------- FLUSH REBOUND ----------
// Biggest drop inside the window: a high followed later by a low. Returns { high, low, lowAt, dropPct }.
function biggestDrop(history, now, windowMs, current) {
  const w = (history || []).filter(([ts]) => ts >= now - windowMs && ts <= now).slice();
  if (isNum(current)) w.push([now, current]);
  let peak = null; let best = { high: null, low: null, lowAt: null, dropPct: 0 };
  for (const [ts, p] of w) {
    if (!isNum(p) || p <= 0) continue;
    if (peak === null || p > peak) peak = p;
    const d = (1 - p / peak) * 100;
    if (d > best.dropPct) best = { high: peak, low: p, lowAt: ts, dropPct: d };
  }
  // the low of the drop is the lowest price after the high
  return best;
}

function checkFlush(m, history, cfg, now) {
  if (!m) return { pass: false, stage: 'universe', reason: 'no market data', numbers: {} };
  const ageDays = isNum(m.pairCreatedAt) ? (now - m.pairCreatedAt) / (1440 * MIN) : null;
  const numbers = { liquidityUsd: r2(m.liquidityUsd), ageDays: r2(ageDays), h1: m.h1 };
  if (!isNum(m.liquidityUsd) || m.liquidityUsd < cfg.minLiquidityUsd) return { pass: false, stage: 'universe', reason: `liquidity $${Math.round(m.liquidityUsd || 0)} < $${cfg.minLiquidityUsd}`, numbers };
  if (!isNum(ageDays) || ageDays < cfg.minAgeDays) return { pass: false, stage: 'universe', reason: `age ${r2(ageDays)} d < ${cfg.minAgeDays} d`, numbers };
  const windowMs = cfg.dropWindowMin * MIN;
  const cover = coverageMin(history, now, windowMs);
  const d = cover >= cfg.minHistoryMin ? biggestDrop(history, now, windowMs, m.priceNative) : { high: null, low: null, dropPct: 0 };
  // DexScreener h1 as a second witness (price now vs 1 h ago), used when it shows a bigger drop
  let dropPct = d.dropPct; let low = d.low; let high = d.high; let source = 'history';
  if (isNum(m.h1) && -m.h1 > dropPct) {
    dropPct = -m.h1; source = 'dexscreener-h1';
    if (isNum(m.priceNative)) {
      high = m.priceNative / (1 + m.h1 / 100);
      const ownLow = windowLow(history, now, windowMs, m.priceNative);
      low = isNum(ownLow) ? Math.min(ownLow, m.priceNative) : m.priceNative;
    }
  }
  const avgHourVol = isNum(m.volume24h) ? m.volume24h / 24 : null;
  const volMult = isNum(m.volume1h) && avgHourVol > 0 ? m.volume1h / avgHourVol : null;
  const ratio = ratioOf(m.buys5m, m.sells5m);
  const aboveLowPct = isNum(low) && low > 0 && isNum(m.priceNative) ? (m.priceNative / low - 1) * 100 : null;
  Object.assign(numbers, { dropPct: r2(dropPct), dropSource: source, dropHigh: high, dropLow: low, historyMin: r2(cover),
    volume1hUsd: r2(m.volume1h), avgHourVolUsd: r2(avgHourVol), volumeMultiple: r2(volMult),
    buys5m: m.buys5m, sells5m: m.sells5m, buySellRatio5m: showRatio(ratio), aboveLowPct: r2(aboveLowPct) });
  if (dropPct < cfg.minDropPct) return { pass: false, stage: 'setup', reason: `drop ${r2(dropPct)}% in ${cfg.dropWindowMin} min < ${cfg.minDropPct}%`, numbers };
  // A drop far bigger than a flush (ACR, 6 Dec: -70.9% in 60 min, then -100%) is a collapse or rug, not a dip to buy.
  if (isNum(cfg.maxDropPct) && dropPct > cfg.maxDropPct) return { pass: false, stage: 'setup', reason: `drop ${r2(dropPct)}% in ${cfg.dropWindowMin} min > ${cfg.maxDropPct}% (a collapse, not a flush)`, numbers };
  if (!isNum(volMult)) return { pass: false, stage: 'setup', reason: 'volume missing', numbers };
  if (volMult < cfg.heavyVolumeMultiple) return { pass: false, stage: 'setup', reason: `1h volume ${r2(volMult)}x the 24h hourly average (< ${cfg.heavyVolumeMultiple}x)`, numbers };
  if (ratio === null) return { pass: false, stage: 'trigger', reason: '5-min txns missing', numbers };
  if (ratio < cfg.minBuySellRatio5m) return { pass: false, stage: 'trigger', reason: `buys/sells ${r2(ratio)}x < ${cfg.minBuySellRatio5m}x`, numbers };
  if (!isNum(aboveLowPct)) return { pass: false, stage: 'trigger', reason: 'low of the drop missing', numbers };
  if (aboveLowPct < cfg.minAboveLowPct) return { pass: false, stage: 'trigger', reason: `only ${r2(aboveLowPct)}% above the low (< ${cfg.minAboveLowPct}%)`, numbers };
  if (aboveLowPct > cfg.maxAboveLowPct) return { pass: false, stage: 'trigger', reason: `${r2(aboveLowPct)}% above the low (> ${cfg.maxAboveLowPct}%: rebound already happened)`, numbers };
  numbers.m5 = m.m5;
  if (cfg.requireM5Up && !(isNum(m.m5) && m.m5 > 0)) return { pass: false, stage: 'trigger', reason: `last 5 min ${isNum(m.m5) ? r2(m.m5) + '%' : 'missing'} (needs > 0)`, numbers };
  return { pass: true, stage: 'signal', reason: `flush: -${r2(dropPct)}% in ${cfg.dropWindowMin} min on ${r2(volMult)}x volume, buys/sells ${showRatio(ratio)}x, +${r2(aboveLowPct)}% off the low`, numbers };
}

// ---------- VOLUME BREAKOUT (6 Dec 2026, t43u) ----------
// Established coin (deep liquidity, 24 h trend not negative) breaks above its own 2-h high on a volume spike:
// the last 5 min traded >= volMultiple x the average 5-min volume of the last 24 h. Held with a trailing stop.
// Backtest (31 liquid coins, 10 days of 5-min candles, 0.8% round-trip cost): spike >= 6x, h24 >= 0: +0.74% per trade,
// both halves positive, but median -1.5% and one coin supplied most of the profit; weaker spikes were negative.
function checkBreakout(m, history, cfg, now) {
  if (!m) return { pass: false, stage: 'universe', reason: 'no market data', numbers: {} };
  const ageDays = isNum(m.pairCreatedAt) ? (now - m.pairCreatedAt) / (1440 * MIN) : null;
  const numbers = { liquidityUsd: r2(m.liquidityUsd), ageDays: r2(ageDays), h24: m.h24 };
  if (!isNum(m.liquidityUsd) || m.liquidityUsd < cfg.minLiquidityUsd) return { pass: false, stage: 'universe', reason: `liquidity $${Math.round(m.liquidityUsd || 0)} < $${cfg.minLiquidityUsd}`, numbers };
  if (isNum(cfg.maxLiquidityUsd) && m.liquidityUsd > cfg.maxLiquidityUsd) return { pass: false, stage: 'universe', reason: `liquidity $${Math.round(m.liquidityUsd)} > $${cfg.maxLiquidityUsd}`, numbers };
  if (!isNum(ageDays) || ageDays < cfg.minAgeDays) return { pass: false, stage: 'universe', reason: `age ${r2(ageDays)} d < ${cfg.minAgeDays} d`, numbers };
  if (!isNum(m.h24) || m.h24 < cfg.minH24Pct || m.h24 > cfg.maxH24Pct) return { pass: false, stage: 'universe', reason: `h24 ${isNum(m.h24) ? r2(m.h24) + '%' : 'missing'} outside ${cfg.minH24Pct}%..${cfg.maxH24Pct}%`, numbers };
  const windowMs = cfg.highWindowMin * MIN;
  const cover = coverageMin(history, now, windowMs);
  numbers.historyMin = r2(cover);
  if (cover < cfg.minHistoryMin) return { pass: false, stage: 'data', reason: `only ${r2(cover)} min of price history (< ${cfg.minHistoryMin})`, numbers };
  // prior high: samples in the window that are older than the last 5 min (the breakout candle itself is excluded)
  let prior = null;
  for (const [ts, p] of history || []) if (ts >= now - windowMs && ts <= now - 5 * MIN && isNum(p) && (prior === null || p > prior)) prior = p;
  if (prior === null) return { pass: false, stage: 'data', reason: 'no prior high in the window', numbers };
  const abovePct = isNum(m.priceNative) && prior > 0 ? (m.priceNative / prior - 1) * 100 : null;
  const avg5mVol = isNum(m.volume24h) ? m.volume24h / 288 : null;
  const volMult = isNum(m.volume5m) && avg5mVol > 0 ? m.volume5m / avg5mVol : null;
  Object.assign(numbers, { priorHigh: prior, aboveHighPct: r2(abovePct), volume5mUsd: r2(m.volume5m), avg5mVolUsd: r2(avg5mVol), volumeMultiple: r2(volMult), m5: m.m5, buys5m: m.buys5m, sells5m: m.sells5m });
  if (!isNum(abovePct) || abovePct < cfg.breakMarginPct) return { pass: false, stage: 'setup', reason: `price ${isNum(abovePct) ? r2(abovePct) + '%' : 'n/a'} vs the ${cfg.highWindowMin}-min high (needs >= +${cfg.breakMarginPct}%)`, numbers };
  if (!isNum(volMult)) return { pass: false, stage: 'setup', reason: 'volume missing', numbers };
  if (volMult < cfg.volMultiple) return { pass: false, stage: 'setup', reason: `5-min volume ${r2(volMult)}x the 24 h 5-min average (< ${cfg.volMultiple}x)`, numbers };
  if (!(isNum(m.m5) && m.m5 > 0)) return { pass: false, stage: 'trigger', reason: `last 5 min ${isNum(m.m5) ? r2(m.m5) + '%' : 'missing'} (needs > 0)`, numbers };
  if (isNum(m.buys5m) && isNum(m.sells5m) && m.buys5m < m.sells5m) return { pass: false, stage: 'trigger', reason: `buys ${m.buys5m} < sells ${m.sells5m} in 5 min`, numbers };
  return { pass: true, stage: 'signal', reason: `breakout: +${r2(abovePct)}% over the ${cfg.highWindowMin}-min high on ${r2(volMult)}x volume`, numbers };
}

// ---------- BIG-COIN RANGE ----------
// candles = GT ohlcv_list [[ts, o, h, l, c, v], ...]. Returns { high, low } or null.
function rangeFromCandles(list) {
  let high = null; let low = null;
  for (const c of Array.isArray(list) ? list : []) {
    const h = Number(c[2]); const l = Number(c[3]);
    if (isNum(h) && h > 0) high = high === null ? h : Math.max(high, h);
    if (isNum(l) && l > 0) low = low === null ? l : Math.min(low, l);
  }
  return high !== null && low !== null ? { high, low } : null;
}

// 5-min candles from own 1-min samples: latest = (now-5m, now] + current price, previous = (now-10m, now-5m].
function lastTwoCandles(history, now, candleMin, current) {
  const span = candleMin * MIN;
  const cur = (history || []).filter(([ts]) => ts > now - span && ts <= now).map(([, p]) => p);
  if (isNum(current)) cur.push(current);
  const prev = (history || []).filter(([ts]) => ts > now - 2 * span && ts <= now - span).map(([, p]) => p);
  if (cur.length < 2 || !prev.length) return null;
  return { open: cur[0], close: cur[cur.length - 1], prevOpen: prev[0], prevClose: prev[prev.length - 1] };
}

function candleTurnsUp(history, now, cfg, m) {
  const c = lastTwoCandles(history, now, cfg.candleMin, m && m.priceNative);
  if (!c) return { pass: false, reason: 'not enough 1-min samples for two 5-min candles', numbers: {} };
  const numbers = { candleOpen: c.open, candleClose: c.close, prevClose: c.prevClose, m5: m ? m.m5 : null };
  if (!(c.close > c.open)) return { pass: false, reason: '5-min candle not green (close <= open)', numbers };
  if (!(c.close > c.prevClose)) return { pass: false, reason: '5-min close not above the previous close', numbers };
  if (m && isNum(m.m5) && !(m.m5 > 0)) return { pass: false, reason: `DexScreener m5 ${m.m5}% not up`, numbers };
  return { pass: true, reason: '5-min candle turned up', numbers };
}

// range = { high, low } of the last 24 h (already merged with own samples and current price)
function checkRange(m, history, range, cfg, now) {
  if (!m) return { pass: false, stage: 'universe', reason: 'no market data', numbers: {} };
  const numbers = { liquidityUsd: r2(m.liquidityUsd) };
  if (!isNum(m.liquidityUsd) || m.liquidityUsd < cfg.minLiquidityUsd) return { pass: false, stage: 'universe', reason: `liquidity $${Math.round(m.liquidityUsd || 0)} < $${cfg.minLiquidityUsd}`, numbers };
  if (!range || !isNum(range.high) || !isNum(range.low) || !(range.high > range.low)) return { pass: false, stage: 'data', reason: 'no 24h range yet', numbers };
  const high = Math.max(range.high, m.priceNative || 0);
  const low = Math.min(range.low, isNum(m.priceNative) ? m.priceNative : Infinity);
  const widthPct = (high / low - 1) * 100;
  const posPct = ((m.priceNative - low) / (high - low)) * 100;
  const mid = (high + low) / 2;
  Object.assign(numbers, { rangeHigh: high, rangeLow: low, rangeMid: mid, rangeWidthPct: r2(widthPct), rangePosPct: r2(posPct), midUpsidePct: r2((mid / m.priceNative - 1) * 100) });
  if (widthPct < cfg.minRangeWidthPct) return { pass: false, stage: 'setup', reason: `24h range only ${r2(widthPct)}% wide (< ${cfg.minRangeWidthPct}%)`, numbers };
  if (!isNum(posPct) || posPct > cfg.bottomZonePct) return { pass: false, stage: 'setup', reason: `price at ${r2(posPct)}% of the 24h range (> bottom ${cfg.bottomZonePct}%)`, numbers };
  const turn = candleTurnsUp(history, now, cfg, m);
  Object.assign(numbers, turn.numbers);
  if (!turn.pass) return { pass: false, stage: 'trigger', reason: turn.reason, numbers };
  return { pass: true, stage: 'signal', reason: `range: price at ${r2(posPct)}% of a ${r2(widthPct)}% 24h range, ${turn.reason}`, numbers };
}

// ---------- FRESH POOLS ----------
function checkFresh(m, cfg, now) {
  if (!m) return { pass: false, stage: 'universe', reason: 'no market data', numbers: {} };
  const ageMin = isNum(m.pairCreatedAt) ? (now - m.pairCreatedAt) / MIN : null;
  const txns = isNum(m.buys1h) && isNum(m.sells1h) ? m.buys1h + m.sells1h : null;
  const ratio = ratioOf(m.buys1h, m.sells1h);
  const numbers = { poolAgeMin: r2(ageMin), liquidityUsd: r2(m.liquidityUsd), txnsSinceCreation: txns, buys: m.buys1h, sells: m.sells1h, buySellRatio: showRatio(ratio) };
  if (!isNum(ageMin)) return { pass: false, stage: 'universe', reason: 'pool age missing', numbers };
  if (ageMin < cfg.minPoolAgeMin) return { pass: false, stage: 'universe', reason: `pool ${r2(ageMin)} min old (< ${cfg.minPoolAgeMin})`, numbers };
  if (ageMin > cfg.maxPoolAgeMin) return { pass: false, stage: 'universe', reason: `pool ${r2(ageMin)} min old (> ${cfg.maxPoolAgeMin})`, numbers };
  if (!isNum(m.liquidityUsd) || m.liquidityUsd < cfg.minLiquidityUsd) return { pass: false, stage: 'universe', reason: `liquidity $${Math.round(m.liquidityUsd || 0)} < $${cfg.minLiquidityUsd}`, numbers };
  if (txns === null) return { pass: false, stage: 'setup', reason: 'txns missing', numbers };
  if (txns < cfg.minTxns) return { pass: false, stage: 'setup', reason: `${txns} trades since creation (< ${cfg.minTxns})`, numbers };
  if (ratio < cfg.minBuySellRatio) return { pass: false, stage: 'setup', reason: `buys/sells ${r2(ratio)}x < ${cfg.minBuySellRatio}x`, numbers };
  return { pass: true, stage: 'signal', reason: `fresh: pool ${r2(ageMin)} min old, $${Math.round(m.liquidityUsd)} liquidity, ${txns} trades, buys/sells ${showRatio(ratio)}x`, numbers };
}

// Parse a GT pool (new_pools / trending) into a fresh-watch entry, or null.
function freshFromGtPool(pool, now, cfg) {
  const a = pool && pool.attributes; if (!a) return null;
  const baseId = pool.relationships && pool.relationships.base_token && pool.relationships.base_token.data && pool.relationships.base_token.data.id;
  const quoteId = pool.relationships && pool.relationships.quote_token && pool.relationships.quote_token.data && pool.relationships.quote_token.data.id;
  if (!baseId || !baseId.startsWith('solana_')) return null;
  const created = Date.parse(a.pool_created_at);
  if (!isNum(created)) return null;
  const ageMin = (now - created) / MIN;
  if (ageMin < 0 || ageMin > cfg.maxPoolAgeMin) return null;
  const reserve = Number(a.reserve_in_usd);
  if (!(reserve >= cfg.minReserveToWatchUsd)) return null;
  return { mint: baseId.slice('solana_'.length), quote: quoteId ? quoteId.slice('solana_'.length) : null, pool: a.address, symbol: String(a.name || '').split(' / ')[0].trim(), poolCreatedAt: created, reserveUsd: reserve };
}

// ---------- after-cost P&L, with partial sells ----------
// trade.realisedSol = SOL already received from partial sells, trade.partials = [{...}] (one network fee each).
function tradePnl(trade, restQuoteSol, feeSolPerSwap) {
  const partialN = (trade.partials || []).length;
  const back = (trade.realisedSol || 0) + (isNum(restQuoteSol) ? restQuoteSol : 0);
  const feesSol = feeSolPerSwap * (2 + partialN);
  const pnlSol = back - feesSol - trade.sizeSol;
  return { pnlSol, pnlPct: (pnlSol / trade.sizeSol) * 100, backSol: back, feesSol };
}

// % of the part still held, vs its own cost basis (used by the FRESH trailing stop)
function restLegPct(trade, restQuoteSol) {
  const basis = trade.restCostSol || trade.sizeSol;
  return isNum(restQuoteSol) && basis > 0 ? (restQuoteSol / basis - 1) * 100 : null;
}

// BigInt half of a raw token amount string
function splitRaw(raw, fraction) {
  const total = BigInt(String(raw));
  const den = 1000n; const num = BigInt(Math.round(fraction * 1000));
  const part = (total * num) / den;
  return { part: part.toString(), rest: (total - part).toString() };
}

// ---------- exits ----------
function decideExitFlush(trade, pnlPct, cfg, now, maxQuoteFailures) {
  const heldMin = (now - trade.openedAt) / MIN;
  if ((trade.quoteFailures || 0) >= maxQuoteFailures) return { exit: true, reason: 'QUOTE_FAILED', note: `${trade.quoteFailures} sell quotes failed in a row – closing at last good quote` };
  if (!isNum(pnlPct)) return { exit: false, reason: null };
  if (pnlPct >= cfg.takeProfitPct) return { exit: true, reason: 'TAKE_PROFIT', note: `P&L ${r2(pnlPct)}% >= +${cfg.takeProfitPct}%` };
  if (isNum(cfg.lockArmPct) && isNum(trade.peakPnlPct) && trade.peakPnlPct >= cfg.lockArmPct && pnlPct <= cfg.lockFloorPct) {
    return { exit: true, reason: 'PROFIT_LOCK', note: `peak +${r2(trade.peakPnlPct)}% (>= +${cfg.lockArmPct}%), now ${r2(pnlPct)}% <= +${cfg.lockFloorPct}%` };
  }
  if (pnlPct <= cfg.stopLossPct) return { exit: true, reason: 'STOP_LOSS', note: `P&L ${r2(pnlPct)}% <= ${cfg.stopLossPct}%` };
  if (heldMin >= cfg.maxHoldMin) return { exit: true, reason: 'TIME_LIMIT', note: `held ${r2(heldMin)} min >= ${cfg.maxHoldMin} min` };
  if (heldMin >= cfg.notUpCheckMin && pnlPct <= 0) return { exit: true, reason: 'NOT_UP', note: `held ${r2(heldMin)} min, P&L ${r2(pnlPct)}% <= 0%` };
  return { exit: false, reason: null };
}

// BREAKOUT: hard stop, then a trailing stop once the peak reaches lockArmPct; early NO_PROGRESS exit when the peak
// never reached noProgressPeakPct within noProgressMin; hard time cap.
function decideExitBreakout(trade, pnlPct, cfg, now, maxQuoteFailures) {
  const heldMin = (now - trade.openedAt) / MIN;
  if ((trade.quoteFailures || 0) >= maxQuoteFailures) return { exit: true, reason: 'QUOTE_FAILED', note: `${trade.quoteFailures} sell quotes failed in a row – closing at last good quote` };
  if (!isNum(pnlPct)) return { exit: false, reason: null };
  if (pnlPct <= cfg.stopLossPct) return { exit: true, reason: 'STOP_LOSS', note: `P&L ${r2(pnlPct)}% <= ${cfg.stopLossPct}%` };
  const peak = Math.max(isNum(trade.peakPnlPct) ? trade.peakPnlPct : pnlPct, pnlPct);
  if (peak >= cfg.lockArmPct && pnlPct <= peak - cfg.trailPoints) {
    return { exit: true, reason: 'TRAIL_STOP', note: `peak +${r2(peak)}% (>= +${cfg.lockArmPct}%), now ${r2(pnlPct)}% is ${r2(peak - pnlPct)} points below it (trail ${cfg.trailPoints})` };
  }
  if (isNum(cfg.noProgressMin) && isNum(cfg.noProgressPeakPct) && heldMin >= cfg.noProgressMin && peak < cfg.noProgressPeakPct) {
    return { exit: true, reason: 'NO_PROGRESS', note: `held ${r2(heldMin)} min, peak ${r2(peak)}% never reached +${cfg.noProgressPeakPct}% (now ${r2(pnlPct)}%)` };
  }
  if (heldMin >= cfg.maxHoldMin) return { exit: true, reason: 'TIME_LIMIT', note: `held ${r2(heldMin)} min >= ${cfg.maxHoldMin} min` };
  return { exit: false, reason: null };
}

// priceNow = latest DexScreener priceNative (SOL), trade.entry.rangeMid = middle of the 24h range at entry
function decideExitRange(trade, pnlPct, cfg, now, maxQuoteFailures, priceNow) {
  const heldMin = (now - trade.openedAt) / MIN;
  if ((trade.quoteFailures || 0) >= maxQuoteFailures) return { exit: true, reason: 'QUOTE_FAILED', note: `${trade.quoteFailures} sell quotes failed in a row – closing at last good quote` };
  if (!isNum(pnlPct)) return { exit: false, reason: null };
  if (pnlPct >= cfg.takeProfitPct) return { exit: true, reason: 'TAKE_PROFIT', note: `P&L ${r2(pnlPct)}% >= +${cfg.takeProfitPct}%` };
  const mid = trade.entry && trade.entry.rangeMid;
  if (isNum(mid) && isNum(priceNow) && priceNow >= mid) return { exit: true, reason: 'RANGE_MID', note: `price ${priceNow} reached the range middle ${r4(mid)} (P&L ${r2(pnlPct)}%)` };
  if (pnlPct <= cfg.stopLossPct) return { exit: true, reason: 'STOP_LOSS', note: `P&L ${r2(pnlPct)}% <= ${cfg.stopLossPct}%` };
  if (heldMin >= cfg.maxHoldMin) return { exit: true, reason: 'TIME_LIMIT', note: `held ${r2(heldMin)} min >= ${cfg.maxHoldMin} min` };
  return { exit: false, reason: null };
}

// FRESH: before the partial: profit lock (once +5%, sell at <= +1%), stop -10% / sell half at +15%; after: trail the rest 10 points off its own peak.
// legPct = % of the part still held vs its cost basis; trade.legPeakPct = its peak.
function decideExitFresh(trade, pnlPct, legPct, cfg, now, maxQuoteFailures) {
  const heldMin = (now - trade.openedAt) / MIN;
  if ((trade.quoteFailures || 0) >= maxQuoteFailures) return { exit: true, reason: 'QUOTE_FAILED', note: `${trade.quoteFailures} sell quotes failed in a row – closing at last good quote` };
  if (!isNum(pnlPct)) return { exit: false, reason: null };
  const partialDone = (trade.partials || []).length > 0;
  if (!partialDone) {
    // Profit lock (quoted after-cost P&L): once +lockArmPct was reached, sell at <= +lockFloorPct.
    if (isNum(cfg.lockArmPct) && isNum(trade.peakPnlPct) && trade.peakPnlPct >= cfg.lockArmPct && pnlPct <= cfg.lockFloorPct) {
      return { exit: true, reason: 'PROFIT_LOCK', note: `peak +${r2(trade.peakPnlPct)}% (>= +${cfg.lockArmPct}%), now ${r2(pnlPct)}% <= +${cfg.lockFloorPct}%` };
    }
    if (pnlPct <= cfg.stopLossPct) return { exit: true, reason: 'STOP_LOSS', note: `P&L ${r2(pnlPct)}% <= ${cfg.stopLossPct}%` };
    if (pnlPct >= cfg.partialAtPct) return { exit: false, partial: true, reason: 'PARTIAL_TP', note: `P&L ${r2(pnlPct)}% >= +${cfg.partialAtPct}%: selling half` };
    // No progress (replaces most of the hard 45-min cap): peak still under noProgressPeakPct after noProgressMin.
    const peak0 = Math.max(isNum(trade.peakPnlPct) ? trade.peakPnlPct : pnlPct, pnlPct);
    if (isNum(cfg.noProgressMin) && isNum(cfg.noProgressPeakPct) && heldMin >= cfg.noProgressMin && peak0 < cfg.noProgressPeakPct) {
      return { exit: true, reason: 'NO_PROGRESS', note: `held ${r2(heldMin)} min, peak ${r2(peak0)}% never reached +${cfg.noProgressPeakPct}% (now ${r2(pnlPct)}%)` };
    }
  } else if (isNum(legPct)) {
    const peak = Math.max(isNum(trade.legPeakPct) ? trade.legPeakPct : legPct, legPct);
    if (legPct <= cfg.stopLossPct) return { exit: true, reason: 'STOP_LOSS', note: `rest ${r2(legPct)}% <= ${cfg.stopLossPct}%` };
    // Runner: once the rest is >= runnerArmLegPct above its cost, trail it runnerTrailPoints (wider) instead of trailPoints.
    const runner = isNum(cfg.runnerArmLegPct) && isNum(cfg.runnerTrailPoints) && peak >= cfg.runnerArmLegPct;
    const trail = runner ? cfg.runnerTrailPoints : cfg.trailPoints;
    if (legPct <= peak - trail) return { exit: true, reason: 'TRAIL_STOP', note: `rest ${r2(legPct)}% is ${r2(peak - legPct)} points below its peak ${r2(peak)}% (trail ${trail}${runner ? ', runner' : ''})` };
  }
  // After the partial the rest is governed only by its own stop and trail (no time cap), so runners are not cut by the clock.
  if (partialDone && cfg.noTimeCapAfterPartial) return { exit: false, reason: null };
  if (heldMin >= cfg.maxHoldMin) {
    // Still in profit at the cap (QI #2: +21.16% at its peak after 45 min): trail off the peak, don't hard-exit.
    if (isNum(pnlPct) && pnlPct > 0) {
      const peak = Math.max(isNum(trade.peakPnlPct) ? trade.peakPnlPct : pnlPct, pnlPct);
      const trail = cfg.trailPoints || 10;
      if (pnlPct <= peak - trail) return { exit: true, reason: 'TRAIL_STOP', note: `past ${cfg.maxHoldMin} min hold, P&L ${r2(pnlPct)}% is ${r2(peak - pnlPct)} points below peak ${r2(peak)}% (trail ${trail} instead of a hard time exit)` };
      return { exit: false, reason: null };
    }
    return { exit: true, reason: 'TIME_LIMIT', note: `held ${r2(heldMin)} min >= ${cfg.maxHoldMin} min` };
  }
  return { exit: false, reason: null };
}

// ---------- BREAKOUT entry confirmation ----------
// A break arms a pending entry; the NEXT completed confirmCandleMin candle after the break candle must close above the
// breakout level (prior high x (1 + breakMarginPct)). Close = last own price sample inside that candle.
// Returns { pending, signal, event } – pending: state to keep (null = drop), signal: a passing result to buy on.
function stepBreakoutConfirm(pending, res, history, now, cfg) {
  const cMin = cfg.confirmCandleMin;
  if (!isNum(cMin) || cMin <= 0) return { pending: null, signal: res && res.pass ? res : null, event: null };
  const cMs = cMin * MIN;
  if (pending) {
    if (res && res.stage === 'universe') return { pending: null, signal: null, event: 'dropped', note: res.reason };
    if (now < pending.confirmAt) return { pending, signal: null, event: null };
    let close = null; let closeTs = null;
    for (const [ts, p] of history || []) if (ts > pending.confirmAt - cMs && ts <= pending.confirmAt && isNum(p) && (closeTs === null || ts >= closeTs)) { close = p; closeTs = ts; }
    if (close === null) {
      if (now >= pending.confirmAt + cMs) return { pending: null, signal: null, event: 'expired', note: 'no price sample in the confirmation candle' };
      return { pending, signal: null, event: null };
    }
    const pct = (close / pending.level - 1) * 100;
    const numbers = Object.assign({}, pending.numbers, { level: pending.level, confirmClose: close, confirmAbovePct: r2(pct), armedAt: new Date(pending.armedAt).toISOString() });
    if (close > pending.level) {
      return { pending: null, event: 'confirmed', signal: { pass: true, stage: 'signal', reason: `breakout confirmed: ${cMin}-min candle closed ${r2(pct)}% above the breakout level (${pending.reason})`, numbers } };
    }
    return { pending: null, signal: null, event: 'failed', note: `${cMin}-min candle closed ${r2(pct)}% vs the breakout level`, numbers };
  }
  if (!res || !res.pass || !isNum(res.numbers && res.numbers.priorHigh)) return { pending: null, signal: null, event: null };
  const level = res.numbers.priorHigh * (1 + cfg.breakMarginPct / 100);
  const breakCandleEnd = Math.ceil(now / cMs) * cMs;
  return { pending: { armedAt: now, level, confirmAt: breakCandleEnd + cMs, reason: res.reason, numbers: res.numbers }, signal: null, event: 'armed' };
}

// ---------- QUOTE GUARD (paper exits) ----------
// What the DexScreener price says the held tokens are worth, scaled from the entry (sizeSol bought tokensRaw at
// entry.priceNative), so token decimals are not needed. null when anything is missing.
function dsImpliedSol(trade, priceNow, heldRaw) {
  const p0 = Number(trade && trade.entry && trade.entry.priceNative);
  const total = Number(trade && trade.tokensRaw);
  const held = Number(heldRaw != null ? heldRaw : (trade && (trade.tokensLeftRaw || trade.tokensRaw)));
  const p = Number(priceNow);
  if (!(p0 > 0 && p > 0 && total > 0 && held > 0 && trade.sizeSol > 0)) return null;
  return trade.sizeSol * (held / total) * (p / p0);
}

// One mark: a Jupiter sell quote more than maxBelowDsPct below the DexScreener-implied value is SUSPECT.
// action: 'ok' (use the quote; event 'cleared' if a guard was running), 'hold' (do not exit on it, re-quote next tick),
// 'confirm' (still suspect after holdMs and DexScreener liquidity/price or LIQ_SHOCK confirm the drop: real, exit on it),
// 'accept' (still suspect after maxGuardMs without confirmation: use the quote, but an exit on it never sets a rug ban).
// Mutates trade.quoteGuard.
function quoteGuardStep(trade, o, cfg) {
  const gapPct = isNum(o.dsSol) && o.dsSol > 0 && isNum(o.quoteSol) ? (o.quoteSol / o.dsSol - 1) * 100 : null;
  const suspect = Boolean(cfg && cfg.enabled) && gapPct !== null && gapPct < -cfg.maxBelowDsPct;
  const g = trade.quoteGuard;
  if (!suspect) {
    if (g) { delete trade.quoteGuard; return { action: 'ok', event: 'cleared', gapPct, heldMs: o.now - g.since, checks: g.checks }; }
    return { action: 'ok', event: null, gapPct };
  }
  if (!g) {
    trade.quoteGuard = { since: o.now, checks: 1, firstGapPct: r2(gapPct), dsPriceAtStart: o.dsPrice, dsLiqAtStart: o.dsLiq, warned: false, accepted: false };
    return { action: 'hold', event: 'start', gapPct, heldMs: 0, checks: 1 };
  }
  g.checks += 1; g.lastGapPct = r2(gapPct);
  const heldMs = o.now - g.since;
  if (g.accepted) return { action: 'accept', event: null, gapPct, heldMs, checks: g.checks };
  if (heldMs < cfg.holdMs) return { action: 'hold', event: null, gapPct, heldMs, checks: g.checks };
  const drop = (a, b) => (isNum(a) && isNum(b) && a > 0 ? (1 - b / a) * 100 : null);
  const liqDrop = drop(g.dsLiqAtStart, o.dsLiq); const priceDrop = drop(g.dsPriceAtStart, o.dsPrice);
  const confirmed = Boolean(o.shockExit) || (liqDrop !== null && liqDrop >= cfg.confirmDropPct) || (priceDrop !== null && priceDrop >= cfg.confirmDropPct);
  if (confirmed) {
    return { action: 'confirm', event: 'confirmed', gapPct, heldMs, checks: g.checks, liqDropPct: r2(liqDrop), priceDropPct: r2(priceDrop), shock: Boolean(o.shockExit) };
  }
  if (heldMs >= cfg.maxGuardMs) {
    g.accepted = true;
    return { action: 'accept', event: 'timeout', gapPct, heldMs, checks: g.checks, liqDropPct: r2(liqDrop), priceDropPct: r2(priceDrop) };
  }
  const first = !g.warned; g.warned = true;
  return { action: 'hold', event: first ? 'unconfirmed' : null, gapPct, heldMs, checks: g.checks, liqDropPct: r2(liqDrop), priceDropPct: r2(priceDrop) };
}

// ---------- per-strategy risk (own loss streak / cooldown) ----------
function checkStrategyCooldown(sr, now) {
  if (sr && sr.cooldownUntil && now < sr.cooldownUntil) return { pass: false, reason: `strategy loss-streak pause until ${new Date(sr.cooldownUntil).toISOString()}`, numbers: { consecutiveLosses: sr.consecutiveLosses } };
  return { pass: true, reason: 'strategy cooldown ok', numbers: {} };
}

// Book one closed trade into a strategy's own risk record. Returns true if a cooldown started.
function bookStrategyLoss(sr, pnlSol, cfg, now) {
  if (pnlSol < 0) sr.consecutiveLosses = (sr.consecutiveLosses || 0) + 1; else sr.consecutiveLosses = 0;
  if (sr.consecutiveLosses >= cfg.maxConsecutiveLosses) {
    sr.cooldownUntil = now + cfg.lossStreakPauseHours * 60 * MIN;
    sr.consecutiveLosses = 0;
    return true;
  }
  return false;
}

// trades that belong to the 7-day comparison (not legacy, opened at/after the test start)
function inTest(t, test) {
  return Boolean(test && t && !t.legacy && t.openedAt >= test.startedAt);
}

function testDay(test, now) {
  if (!test || !test.startedAt) return null;
  const days = test.days || 7;
  const elapsed = (now - test.startedAt) / (1440 * MIN);
  return { day: Math.min(days, Math.floor(elapsed) + 1), of: days, elapsedDays: r2(elapsed), complete: elapsed >= days, label: elapsed >= days ? `test complete (${days} days)` : `day ${Math.floor(elapsed) + 1} of ${days}` };
}

// ---------- FRESH: LP locked / burned ----------
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function encodeBase58(buf) {
  let n = BigInt('0x' + (Buffer.from(buf).toString('hex') || '0'));
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of buf) { if (b === 0) out = '1' + out; else break; }
  return out;
}

// ---------- canonical PumpSwap pool of a pump.fun graduate (pure; no keys, only address math) ----------
function findPda(seeds, programId) {
  const crypto = require('crypto');
  const { isOnCurve, decodeBase58 } = require('./oncurve');
  const prog = Buffer.from(decodeBase58(programId));
  for (let bump = 255; bump >= 0; bump--) {
    const h = crypto.createHash('sha256');
    for (const sd of seeds) h.update(sd);
    h.update(Buffer.from([bump])); h.update(prog); h.update(Buffer.from('ProgramDerivedAddress'));
    const addr = encodeBase58(h.digest());
    if (!isOnCurve(addr)) return addr;
  }
  return null;
}

function canonicalPumpSwapPool(mint, cc, lc, solMint) {
  if (!cc || !cc.enabled || typeof mint !== 'string' || !mint.endsWith(cc.mintSuffix || 'pump')) return null;
  const { decodeBase58 } = require('./oncurve');
  const m = decodeBase58(mint); if (!m || m.length !== 32) return null;
  const creator = findPda([Buffer.from('pool-authority'), Buffer.from(m)], cc.pumpProgram);
  if (!creator) return null;
  const pool = findPda([Buffer.from('pool'), Buffer.alloc(2), Buffer.from(decodeBase58(creator)), Buffer.from(m), Buffer.from(decodeBase58(solMint))], lc.pumpSwapProgram);
  return pool ? { pool, creator } : null;
}

// Every hop of a Jupiter quote goes through this one pool
function quoteOnlyVia(quote, pool) {
  const plan = quote && Array.isArray(quote.routePlan) ? quote.routePlan : null;
  return Boolean(plan && plan.length && plan.every((r) => r && r.swapInfo && r.swapInfo.ammKey === pool));
}

// DexScreener pair -> the non-SOL mint it trades (base or quote), or null if too old / too thin / not a SOL pair.
function freshMintFromDsPair(pair, now, cfg, solMint) {
  if (!pair || (pair.chainId && pair.chainId !== 'solana')) return null;
  if (!pair.baseToken || !pair.quoteToken) return null;
  const base = pair.baseToken.address;
  const quote = pair.quoteToken.address;
  let mint = null; let symbol = '';
  if (base && quote === solMint) { mint = base; symbol = pair.baseToken.symbol || ''; }
  else if (quote && base === solMint) { mint = quote; symbol = pair.quoteToken.symbol || ''; }
  if (!mint) return null;
  const created = Number(pair.pairCreatedAt);
  if (!isNum(created)) return null;
  const ageMin = (now - created) / MIN;
  if (ageMin < 0 || ageMin > cfg.maxPoolAgeMin) return null;
  const reserve = Number(pair.liquidity && pair.liquidity.usd);
  if (!(reserve >= cfg.minReserveToWatchUsd)) return null;
  return { mint, dsPool: pair.pairAddress || null, dex: pair.dexId || null, symbol: String(symbol || '').trim(),
    dsPoolCreatedAt: created, dsReserveUsd: Number.isFinite(reserve) ? reserve : 0 };
}

// GT pool -> the non-SOL mint it trades (base or quote), or null (kept for tests; production scout no longer calls GT)
function freshMintFromGtPool(pool, now, cfg, solMint) {
  const a = pool && pool.attributes; if (!a) return null;
  const id = (side) => { const d = pool.relationships && pool.relationships[side] && pool.relationships[side].data; return d && d.id && d.id.startsWith('solana_') ? d.id.slice(7) : null; };
  const base = id('base_token'); const quote = id('quote_token');
  let mint = null; let symIdx = 0;
  if (base && quote === solMint) mint = base; else if (quote && base === solMint) { mint = quote; symIdx = 1; }
  if (!mint) return null;
  const created = Date.parse(a.pool_created_at);
  if (!isNum(created)) return null;
  const ageMin = (now - created) / MIN;
  if (ageMin < 0 || ageMin > cfg.maxPoolAgeMin) return null;
  const dex = pool.relationships && pool.relationships.dex && pool.relationships.dex.data ? pool.relationships.dex.data.id : null;
  return { mint, gtPool: a.address, dex, symbol: String(a.name || '').split(' / ')[symIdx].trim(), gtPoolCreatedAt: created, gtReserveUsd: Number(a.reserve_in_usd) || 0 };
}

// RugCheck: the market whose pubkey is our pool
function lpFromRugcheck(report, poolAddress) {
  const list = report && Array.isArray(report.lpMarkets) ? report.lpMarkets : null;
  if (!list || !poolAddress) return null;
  const mk = list.find((x) => x.pubkey === poolAddress);
  if (!mk || typeof mk.lpLockedPct !== 'number') return null;
  return { lockedPct: mk.lpLockedPct, source: 'rugcheck', poolType: mk.marketType || 'unknown' };
}

// PumpSwap pool account (Anchor): 8 disc, u8 bump, u16 index, creator(32) @11, base_mint @43, quote_mint @75,
// lp_mint @107, pool_base_token_account @139, pool_quote_token_account @171, lp_supply u64 @203
function parsePumpSwapPool(data) {
  const d = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'base64');
  if (d.length < 211) return null;
  return { creator: encodeBase58(d.subarray(11, 43)), baseMint: encodeBase58(d.subarray(43, 75)), quoteMint: encodeBase58(d.subarray(75, 107)),
    lpMint: encodeBase58(d.subarray(107, 139)), lpSupply: d.readBigUInt64LE(203).toString() };
}

// share of the LP that no longer exists (burned): pool.lp_supply vs the LP mint's current supply
function burnedPct(poolLpSupplyRaw, mintSupplyRaw) {
  const pool = BigInt(String(poolLpSupplyRaw)); const sup = BigInt(String(mintSupplyRaw));
  if (pool <= 0n) return null;
  const burned = pool > sup ? pool - sup : 0n;
  return Number((burned * 1000000n) / pool) / 10000;
}

// info = { lockedPct, source, poolType } or { unverified: reason }
function checkLpLock(info, cfg) {
  if (!info || info.unverified) return { pass: false, kind: 'unverified', reason: `LP lock/burn could not be verified (${(info && info.unverified) || 'no data'}) – strict: no buy`, numbers: { lpSource: info && info.source, poolType: info && info.poolType } };
  const numbers = { lpLockedOrBurnedPct: r2(info.lockedPct), lpSource: info.source, poolType: info.poolType };
  if (!(info.lockedPct >= cfg.minLockedOrBurnedPct)) return { pass: false, kind: 'not_locked', reason: `only ${r2(info.lockedPct)}% of the LP is locked/burned (< ${cfg.minLockedOrBurnedPct}%, ${info.poolType}, ${info.source})`, numbers };
  return { pass: true, kind: 'ok', reason: `${r2(info.lockedPct)}% of the LP locked/burned (${info.poolType}, ${info.source})`, numbers };
}

module.exports = {
  findPda, canonicalPumpSwapPool, quoteOnlyVia, freshMintFromDsPair, freshMintFromGtPool,
  encodeBase58, lpFromRugcheck, parsePumpSwapPool, burnedPct, checkLpLock,
  stepBreakoutConfirm, dsImpliedSol, quoteGuardStep,
  TEST_STRATEGIES, strategyOf, biggestDrop, checkFlush, checkBreakout, decideExitBreakout, rangeFromCandles, lastTwoCandles, candleTurnsUp, checkRange,
  checkFresh, freshFromGtPool, tradePnl, restLegPct, splitRaw, decideExitFlush, decideExitRange, decideExitFresh,
  checkStrategyCooldown, bookStrategyLoss, inTest, testDay
};
