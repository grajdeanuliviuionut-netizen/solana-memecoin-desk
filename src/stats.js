'use strict';
/** Stats, CSV export and the Performance agent's analysis — pure functions. */
const { r2, r4 } = require('./rules');

const EXIT_REASONS = ['TAKE_PROFIT', 'STOP_LOSS', 'PROFIT_LOCK', 'BOUNCE_FAILED', 'TIME_LIMIT', 'QUOTE_FAILED', 'NOT_UP', 'RANGE_MID', 'TRAIL_STOP'];

function computeStats(trades) {
  const n = trades.length;
  const exitReasons = {};
  for (const r of EXIT_REASONS) exitReasons[r] = 0;
  for (const t of trades) exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;
  if (!n) {
    return { trades: 0, wins: 0, losses: 0, winRatePct: null, avgPctPerTrade: null, avgPctWithoutBest: null, totalSol: 0, bestTrade: null, worstTrade: null, exitReasons };
  }
  const wins = trades.filter((t) => t.pnlSol > 0).length;
  const sumPct = trades.reduce((s, t) => s + t.pnlPct, 0);
  const sorted = trades.slice().sort((a, b) => b.pnlPct - a.pnlPct);
  const best = sorted[0]; const worst = sorted[sorted.length - 1];
  const withoutBest = n > 1 ? (sumPct - best.pnlPct) / (n - 1) : null;
  const brief = (t) => ({ coin: t.symbol, mint: t.mint, pnlPct: r2(t.pnlPct), pnlSol: r4(t.pnlSol), closedAt: new Date(t.closedAt).toISOString(), exitReason: t.exitReason });
  return {
    trades: n,
    wins,
    losses: n - wins,
    winRatePct: r2((wins / n) * 100),
    avgPctPerTrade: r2(sumPct / n),
    avgPctWithoutBest: r2(withoutBest),
    totalSol: r4(trades.reduce((s, t) => s + t.pnlSol, 0)),
    bestTrade: brief(best),
    worstTrade: brief(worst),
    exitReasons
  };
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' ? String(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const CSV_COLUMNS = [
  ['coin', (t) => t.symbol],
  ['strategy', (t) => t.strategy || (t.entry && t.entry.strategy) || 'pullback'],
  ['mint', (t) => t.mint],
  ['opened_utc', (t) => new Date(t.openedAt).toISOString()],
  ['closed_utc', (t) => new Date(t.closedAt).toISOString()],
  ['minutes_held', (t) => r2((t.closedAt - t.openedAt) / 60000)],
  ['entry_sol', (t) => t.sizeSol],
  ['tokens_bought_raw', (t) => t.tokensRaw],
  ['exit_sol_from_sell_quote', (t) => r4(t.exitSol)],
  ['network_fees_sol', (t) => r4(t.feesSol)],
  ['pnl_sol', (t) => r4(t.pnlSol)],
  ['pnl_pct', (t) => r2(t.pnlPct)],
  ['peak_pnl_pct', (t) => r2(t.peakPnlPct)],
  ['exit_reason', (t) => t.exitReason],
  ['exit_note', (t) => t.exitNote],
  ['round_trip_cost_pct', (t) => t.entry && t.entry.roundTripCostPct],
  ['entry_price_sol', (t) => t.entry && t.entry.priceNative],
  ['entry_liquidity_usd', (t) => t.entry && t.entry.liquidityUsd],
  ['entry_volume24h_usd', (t) => t.entry && t.entry.volume24h],
  ['entry_h24_pct', (t) => t.entry && t.entry.h24],
  ['entry_h6_pct', (t) => t.entry && t.entry.h6],
  ['entry_h1_pct', (t) => t.entry && t.entry.h1],
  ['entry_m5_pct', (t) => t.entry && t.entry.m5],
  ['entry_vs3h_pct', (t) => t.entry && t.entry.vs3hPct],
  ['entry_pullback_pct', (t) => t.entry && t.entry.pullbackPct],
  ['entry_above_low15m_pct', (t) => t.entry && t.entry.aboveLow15mPct],
  ['entry_buys5m', (t) => t.entry && t.entry.buys5m],
  ['entry_sells5m', (t) => t.entry && t.entry.sells5m],
  ['entry_volume5m_usd', (t) => t.entry && t.entry.volume5m],
  ['entry_top10_holder_pct_without_pools', (t) => t.entry && t.entry.top10HolderPct],
  ['entry_top10_holder_pct_raw', (t) => t.entry && t.entry.top10RawPct],
  ['entry_first_quote_tokens', (t) => t.entry && t.entry.firstQuoteTokens],
  ['entry_requote_diff_pct', (t) => t.entry && t.entry.reQuoteDiffPct],
  ['entry_age_days', (t) => t.entry && t.entry.ageDays],
  ['approved_by', (t) => (t.approvedBy || []).join(' ')],
  ['vetoed_by', (t) => (t.vetoedBy || []).join(' ')],
  ['ai_note', (t) => t.aiNote || ''],
  // 7-day strategy test (appended so older column positions stay the same)
  ['legacy', (t) => (t.legacy ? 'yes' : 'no')],
  ['partial_sells', (t) => (t.partials || []).length],
  ['partial_sell_sol', (t) => r4((t.partials || []).reduce((a, p) => a + (p.sol || 0), 0))],
  ['entry_drop_pct', (t) => t.entry && t.entry.dropPct],
  ['entry_volume_multiple', (t) => t.entry && t.entry.volumeMultiple],
  ['entry_above_low_pct', (t) => t.entry && t.entry.aboveLowPct],
  ['entry_range_pos_pct', (t) => t.entry && t.entry.rangePosPct],
  ['entry_range_width_pct', (t) => t.entry && t.entry.rangeWidthPct],
  ['entry_range_mid', (t) => t.entry && t.entry.rangeMid],
  ['entry_pool_age_min', (t) => t.entry && t.entry.poolAgeMin],
  ['entry_txns_since_creation', (t) => t.entry && t.entry.txnsSinceCreation],
  ['entry_buy_sell_ratio', (t) => t.entry && t.entry.buySellRatio]
];

function tradesToCsv(trades) {
  const lines = [CSV_COLUMNS.map((c) => c[0]).join(',')];
  for (const t of trades) lines.push(CSV_COLUMNS.map(([, f]) => csvCell(f(t))).join(','));
  return lines.join('\n') + '\n';
}

// ---------- Performance agent analysis ----------
function groupStats(trades) {
  const n = trades.length;
  if (!n) return { n: 0 };
  const avg = trades.reduce((s, t) => s + t.pnlPct, 0) / n;
  return { n, avgPct: r2(avg), totalSol: r4(trades.reduce((s, t) => s + t.pnlSol, 0)), winRatePct: r2((trades.filter((t) => t.pnlSol > 0).length / n) * 100) };
}

/**
 * Writes plain-English suggestions. NEVER changes CONFIG — it returns text only.
 * trades: the trades to review (e.g. yesterday's), allTrades: everything for context.
 */
function performanceReview(trades, allTrades, config, vetoCounts, label) {
  const minN = config.review.minBucketTrades;
  const lines = [];
  const suggestions = [];
  const s = computeStats(trades);
  const all = computeStats(allTrades);
  if (!trades.length) {
    lines.push(`${label}: no closed paper trades to review.`);
  } else {
    lines.push(`${label}: ${s.trades} trades, ${s.wins} wins (${s.winRatePct}%), average ${s.avgPctPerTrade}% per trade after costs, total ${s.totalSol} SOL.`);
    lines.push(s.avgPctWithoutBest === null ? 'Only one trade, so there is no "without best trade" figure yet.' : `Without the single best trade the average is ${s.avgPctWithoutBest}% per trade.`);
  }
  lines.push(`All-time: ${all.trades} trades, total ${all.totalSol} SOL, average ${all.avgPctPerTrade ?? 'n/a'}% (without best: ${all.avgPctWithoutBest ?? 'n/a'}%).`);

  const pool = allTrades; // rule analysis uses all trades for sample size
  // Exit reasons
  for (const reason of EXIT_REASONS) {
    const g = groupStats(pool.filter((t) => t.exitReason === reason));
    if (g.n) lines.push(`Exit ${reason}: ${g.n} trades, average ${g.avgPct}%, total ${g.totalSol} SOL.`);
  }
  const bf = groupStats(pool.filter((t) => t.exitReason === 'BOUNCE_FAILED' || t.exitReason === 'TIME_LIMIT'));
  if (bf.n >= minN && bf.n / Math.max(1, pool.length) > 0.4) {
    suggestions.push(`${bf.n} of ${pool.length} trades (${r2((bf.n / pool.length) * 100)}%) ended on the time rules, averaging ${bf.avgPct}%. The bounce often never comes: consider a stricter bounce filter (e.g. entry.minBuySellRatio5m above ${config.entry.minBuySellRatio5m}).`);
  }
  const sl = groupStats(pool.filter((t) => t.exitReason === 'STOP_LOSS'));
  if (sl.n >= minN && sl.n / Math.max(1, pool.length) > 0.35) {
    suggestions.push(`Stop losses are ${r2((sl.n / pool.length) * 100)}% of trades (${sl.n}, average ${sl.avgPct}%). Consider requiring a shallower pullback (entry.pullbackMaxPct below ${config.entry.pullbackMaxPct}) or a stronger trend (entry.minH24Pct above ${config.entry.minH24Pct}).`);
  }

  // Bucket comparisons on entry numbers: which settings helped or hurt
  const compare = (name, key, cut, settingHint) => {
    const withV = pool.filter((t) => t.entry && typeof t.entry[key] === 'number');
    const lo = groupStats(withV.filter((t) => t.entry[key] < cut));
    const hi = groupStats(withV.filter((t) => t.entry[key] >= cut));
    if (lo.n && hi.n) lines.push(`${name} < ${cut}: ${lo.n} trades avg ${lo.avgPct}% | >= ${cut}: ${hi.n} trades avg ${hi.avgPct}%.`);
    if (lo.n >= minN && hi.n >= minN && Math.abs(lo.avgPct - hi.avgPct) >= 1) {
      const better = lo.avgPct > hi.avgPct ? `below ${cut}` : `at or above ${cut}`;
      suggestions.push(`${name}: trades ${better} did better (${lo.avgPct}% vs ${hi.avgPct}% average, ${lo.n} vs ${hi.n} trades). ${settingHint}`);
    }
  };
  compare('Round-trip cost %', 'roundTripCostPct', 0.6, 'Consider adjusting cost.maxRoundTripPct.');
  compare('Pullback depth %', 'pullbackPct', 12, 'Consider adjusting entry.pullbackMinPct / entry.pullbackMaxPct.');
  compare('24h change %', 'h24', 40, 'Consider adjusting entry.minH24Pct.');
  compare('Bounce above 15-min low %', 'aboveLow15mPct', 3, 'Consider adjusting entry.minAboveLow15mPct.');
  compare('Liquidity USD', 'liquidityUsd', 500000, 'Consider adjusting entry.minLiquidityUsd / entry.maxLiquidityUsd.');

  if (all.trades >= minN && all.avgPctWithoutBest !== null && all.avgPctWithoutBest <= 0 && all.avgPctPerTrade > 0) {
    suggestions.push(`Warning: profit depends on one trade. Average is ${all.avgPctPerTrade}% but ${all.avgPctWithoutBest}% without the best trade.`);
  }
  if (vetoCounts) {
    const top = Object.entries(vetoCounts).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([a, c]) => `${a} ${c}`).join(', ');
    if (top) lines.push(`Candidate vetoes so far by agent: ${top}.`);
  }
  if (!suggestions.length) suggestions.push(pool.length < minN ? `Not enough trades yet (${pool.length}; need ${minN} per group) to judge any rule. Keep the CONFIG unchanged.` : 'No rule stands out as clearly helping or hurting yet. Keep the CONFIG unchanged.');
  return { label, summary: lines, suggestions, note: 'Suggestions only. The Performance agent never changes the CONFIG.' };
}


function statsByStrategy(trades) {
  const groups = {};
  for (const t of trades || []) {
    const k = t.strategy || (t.entry && t.entry.strategy) || 'pullback';
    (groups[k] || (groups[k] = [])).push(t);
  }
  const out = {};
  for (const [k, list] of Object.entries(groups)) out[k] = computeStats(list);
  return out;
}

/**
 * Per-strategy results for the 7-day test (one shared wallet, P&L accounted per strategy).
 * closed/open: all trades; test: state.test; names: strategies to report. Legacy trades are excluded.
 */
function strategyResults(closed, open, test, names, isToday) {
  const tagOf = (t) => t.strategy || (t.entry && t.entry.strategy) || 'pullback';
  const inTest = (t) => Boolean(test && !t.legacy && t.openedAt >= test.startedAt);
  const out = {};
  for (const k of names) {
    const c = (closed || []).filter((t) => inTest(t) && tagOf(t) === k);
    const o = (open || []).filter((t) => inTest(t) && tagOf(t) === k);
    const st = computeStats(c);
    out[k] = Object.assign(st, {
      pnlSol: st.totalSol,
      avgPnlSolPerTrade: c.length ? r4(st.totalSol / c.length) : null,
      today: computeStats(c.filter((t) => isToday(t.closedAt))),
      openTrades: o.length,
      solInTrades: r4(o.reduce((a, t) => a + (t.sizeSol || 0), 0)),
      openPnlSol: r4(o.reduce((a, t) => a + (t.pnlSol || 0), 0))
    });
  }
  return out;
}

module.exports = { computeStats, statsByStrategy, strategyResults, tradesToCsv, performanceReview, EXIT_REASONS };

