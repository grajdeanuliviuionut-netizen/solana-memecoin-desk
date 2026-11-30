'use strict';
/**
 * solana-memecoin-desk — PAPER trading desk on live Solana DEX data.
 * PAPER ONLY: this program has no private key, no wallet, no transaction signing
 * and no swap execution. Jupiter is called only for price QUOTES.
 */
const path = require('path');
const express = require('express');
const { CONFIG } = require('./src/config');
const store = require('./src/store');
const { Desk } = require('./src/team');
const { tradesToCsv } = require('./src/stats');
const { buildRadar, slimTrades } = require('./src/radar');

process.on('unhandledRejection', (e) => console.error('[guard] unhandled rejection (ignored, bot keeps running):', e && e.message ? e.message : e));
process.on('uncaughtException', (e) => console.error('[guard] uncaught exception (ignored, bot keeps running):', e && e.message ? e.message : e));

const { state, loaded } = store.load();
const desk = new Desk(state);
desk.say('CHIEF', loaded
  ? `Desk restarted in PAPER mode. Loaded state: balance ${state.balanceSol.toFixed(4)} SOL, ${state.openTrades.length} open, ${state.closedTrades.length} closed trades.`
  : `New PAPER desk started with ${CONFIG.paper.startBalanceSol} SOL. No keys, no wallet, quotes only.`, { statePath: store.STATE_PATH }, 'info');
desk.save();

const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/status', (req, res) => {
  try { res.json(desk.status()); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/trades.csv', (req, res) => {
  res.setHeader('content-type', 'text/csv; charset=utf-8');
  res.setHeader('content-disposition', 'attachment; filename="paper-trades.csv"');
  res.send(tradesToCsv(state.closedTrades));
});

// Read-only feeds for the neon dashboard: every watched coin with how far it got
// through the buy rules, and the closed-trade list for the equity curve.
app.get('/api/radar', (req, res) => {
  try { res.json(buildRadar(state, Date.now())); } catch (e) { res.status(500).json({ error: e.message }); }
});
// Same array as before; optional filters: ?strategy=flush and/or ?test=1 (only trades of the 7-day test).
app.get('/api/trades', (req, res) => {
  try {
    let list = state.closedTrades;
    if (req.query.strategy) list = list.filter((t) => (t.strategy || (t.entry && t.entry.strategy) || 'pullback') === String(req.query.strategy));
    if (req.query.test === '1' || req.query.test === 'true') list = list.filter((t) => !t.legacy && state.test && t.openedAt >= state.test.startedAt);
    res.json(slimTrades(list, Number(req.query.limit) > 0 ? Math.min(5000, Number(req.query.limit)) : 300));
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Per-strategy results of the 7-day test (also inside /api/status as status.strategies)
app.get('/api/strategies', (req, res) => {
  try { const now = Date.now(); res.json({ test: desk.testStatus(now), strategies: desk.strategyStatus(now), shared: desk.lastShared || null, lastScan: state.lastScan || null }); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/reviews', (req, res) => res.json(state.reviews.slice().reverse()));
// Fresh RugCheck audit log (insiders, risks, creator, mutable metadata, log-only / enforced vetoes)
app.get('/api/fresh-audit', (req, res) => {
  try {
    const out = desk.freshAuditStatus();
    const lim = Number(req.query.limit);
    if (lim > 0) out.entries = out.entries.slice(-Math.min(500, lim));
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/health', (req, res) => res.status(200).json({ ok: true }));

const server = app.listen(Number(process.env.PORT) || 3000, () => {
  const port = server.address().port;
  console.log(`[desk] solana-memecoin-desk (PAPER) listening on port ${port} – open http://localhost:${port}`);
  console.log(`[desk] state file: ${store.STATE_PATH}`);
  const td = desk.testStatus();
  console.log(`[desk] strategy test ${td ? td.id + ' ' + td.label + ' (started ' + td.startedAt + ')' : 'none'}: ${Object.entries(CONFIG.strategies).filter(([, v]) => v.enabled).map(([k, v]) => k + ' ' + v.sizeSol + ' SOL').join(', ')}; momentum ${CONFIG.entry.momentum.enabled ? 'ON' : 'retired'}`);
  console.log(`[desk] AI second opinion for CHIEF: ${CONFIG.ai.enabled ? 'ON (model ' + CONFIG.ai.model + ')' : 'OFF (no XAI_API_KEY)'}`);
});

// Schedules
const safe = (fn) => () => { Promise.resolve().then(fn).catch((e) => console.error('[loop]', e.message)); };
(async () => {
  await desk.runDiscovery();
  await desk.runMarket();
})().catch((e) => console.error('[start]', e.message));
setInterval(safe(() => desk.runDiscovery()), CONFIG.schedule.discoveryEveryMs);
setInterval(safe(() => desk.runMarket()), CONFIG.schedule.marketEveryMs);
setInterval(safe(() => desk.runMark()), CONFIG.schedule.markEveryMs);
setInterval(safe(() => desk.rollDay()), CONFIG.schedule.reviewCheckEveryMs);
setInterval(safe(() => desk.runTuner()), CONFIG.schedule.tunerEveryMs);
setInterval(safe(() => desk.runFreshDiscovery()), CONFIG.schedule.freshDiscoveryEveryMs);
setTimeout(safe(() => desk.runFreshDiscovery()), 45000); // after the first discovery burst
setTimeout(safe(() => desk.runTuner()), 15000); // first look 15 s after start, then hourly

function shutdown(sig) {
  console.log(`[desk] ${sig} received – saving state and exiting.`);
  desk.save();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
