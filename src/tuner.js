'use strict';
/**
 * Pure helpers for the TUNER agent. It may only move CONFIG.entry knobs listed
 * here, one step at a time, and never risk / safety / cost cap / size / mode.
 */
const { r2 } = require('./rules');

function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function setPath(obj, path, value) {
  const parts = path.split('.');
  let o = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (o[parts[i]] == null || typeof o[parts[i]] !== 'object') o[parts[i]] = {};
    o = o[parts[i]];
  }
  o[parts[parts.length - 1]] = value;
}

function clamp(n, min, max) {
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function stepKnob(knob, current, direction) {
  const delta = knob.loosen === 'up'
    ? (direction === 'loosen' ? knob.step : -knob.step)
    : (direction === 'loosen' ? -knob.step : knob.step);
  const raw = (typeof current === 'number' && Number.isFinite(current) ? current : knob.min) + delta;
  const next = clamp(raw, knob.min, knob.max);
  // keep integer knobs integer, percentages to 2 dp
  const rounded = knob.integer ? Math.round(next) : r2(next);
  return clamp(rounded, knob.min, knob.max);
}

function applyOverrides(entry, overrides, knobs) {
  if (!overrides) return entry;
  for (const k of knobs) {
    if (Object.prototype.hasOwnProperty.call(overrides, k.path) && typeof overrides[k.path] === 'number') {
      setPath(entry, k.path, clamp(overrides[k.path], k.min, k.max));
    }
  }
  return entry;
}

function snapshot(entry, knobs) {
  const out = {};
  for (const k of knobs) out[k.path] = getPath(entry, k.path);
  return out;
}

/** One loosen or tighten step across every declared knob. Returns { changes, overrides }. */
function takeStep(entry, knobs, direction) {
  const changes = [];
  const overrides = {};
  for (const k of knobs) {
    const oldVal = getPath(entry, k.path);
    const next = stepKnob(k, oldVal, direction);
    overrides[k.path] = next;
    if (next !== oldVal) changes.push({ path: k.path, from: oldVal, to: next });
  }
  return { changes, overrides };
}

function lastBuyAt(state) {
  let t = 0;
  for (const tr of state.openTrades || []) if (tr.openedAt && tr.openedAt > t) t = tr.openedAt;
  for (const tr of state.closedTrades || []) if (tr.openedAt && tr.openedAt > t) t = tr.openedAt;
  return t || 0;
}

function lastNAvgPct(closed, n) {
  const list = (closed || []).slice(-n);
  if (list.length < n) return null;
  return list.reduce((s, t) => s + (Number(t.pnlPct) || 0), 0) / list.length;
}

/**
 * Decide loosen / tighten / hold. Tightening wins if both conditions fire.
 * Returns { action, reason, avgPct, hoursSinceBuy }.
 */
function decideTuner(state, now, cfg, sinceTs = 0, opts = {}) {
  const noBuyMs = (cfg.noBuyHours || 3) * 3600 * 1000;
  const needN = cfg.tightenAfterTrades || 10;
  const threshold = cfg.tightenIfAvgPctBelow ?? 0;
  // sinceTs (e.g. the start of the 7-day test) counts as a "buy" so new rules get noBuyHours before the first loosen
  const lastBuy = lastBuyAt(state);
  const buyAt = Math.max(lastBuy, sinceTs || 0);
  const hoursSinceBuy = buyAt ? (now - buyAt) / 3600000 : Infinity;
  const closed = state.closedTrades || [];
  // tighten as soon as tightenMinTrades (default: tightenAfterTrades) closed trades exist, over the last <= tightenAfterTrades
  const minN = Math.min(cfg.tightenMinTrades || needN, needN);
  // opts.tightenClosed: the trades allowed to drive TIGHTENING (e.g. only fresh trades taken after the LP check went live).
  // The loosen guard below still looks at every closed test trade, so dropping old trades can never cause a loosen.
  const tClosed = Array.isArray(opts.tightenClosed) ? opts.tightenClosed : closed;
  const useN = Math.min(tClosed.length, needN);
  const avgPct = tClosed.length >= minN ? lastNAvgPct(tClosed, useN) : null;
  if (avgPct !== null && avgPct < threshold && !cfg.neverTighten) {
    return { action: 'tighten', reason: `last ${useN} closed trades average ${r2(avgPct)}% after costs (below ${threshold}%)`, avgPct, hoursSinceBuy };
  }
  // never loosen a strategy that is losing after costs, or one that is paused by its loss streak
  if (opts.paused) return { action: 'hold', reason: 'strategy is paused by its loss streak; not loosening', avgPct, hoursSinceBuy };
  if (cfg.noLoosenIfLosing && closed.length >= 2) {
    const all = lastNAvgPct(closed, Math.min(closed.length, needN));
    if (all !== null && all < threshold) return { action: 'hold', reason: `losing after costs (last ${Math.min(closed.length, needN)} trades average ${r2(all)}%); not loosening`, avgPct: all, hoursSinceBuy };
  }
  if (!buyAt || (now - buyAt) >= noBuyMs) {
    return { action: 'loosen', reason: lastBuy ? `no paper buy in ${r2(hoursSinceBuy)} h (threshold ${cfg.noBuyHours} h)` : (buyAt ? `no paper buy in the ${r2(hoursSinceBuy)} h since the test started` : 'no paper buy yet'), avgPct, hoursSinceBuy };
  }
  return { action: 'hold', reason: lastBuy && lastBuy >= buyAt ? `last buy ${r2(hoursSinceBuy)} h ago, not enough losing trades to tighten` : `test started ${r2(hoursSinceBuy)} h ago (< ${cfg.noBuyHours} h), no losing streak to tighten`, avgPct, hoursSinceBuy };
}

function forbiddenFieldsTouched(before, after) {
  const keys = [
    ['cost', 'maxRoundTripPct'],
    ['paper', 'tradeSizeSol'],
    ['paper', 'startBalanceSol'],
    ['risk', 'maxOpenTrades'],
    ['risk', 'dailyLossLimitSol'],
    ['risk', 'reviewBalanceSol'],
    ['safety', 'maxTop10HolderPct']
  ];
  const hits = [];
  for (const path of keys) {
    let b = before, a = after;
    for (const p of path) { b = b && b[p]; a = a && a[p]; }
    if (b !== a) hits.push(path.join('.'));
  }
  if (before.mode !== after.mode) hits.push('mode');
  return hits;
}

module.exports = {
  getPath, setPath, stepKnob, applyOverrides, snapshot, takeStep,
  lastBuyAt, lastNAvgPct, decideTuner, forbiddenFieldsTouched
};
