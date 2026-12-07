'use strict';
/**
 * The agent team. Ten agents, each with one job, talking through the team chat.
 * PAPER ONLY: no keys, no wallet, no signing, no swap execution. Jupiter is used
 * only for QUOTES (GET /swap/v1/quote), which is how real costs are measured.
 */
const { CONFIG, SOL_MINT } = require('./config');
const { fetchJson, sourceStatus, rateLine, isBackingOff } = require('./http');
const store = require('./store');
const R = require('./rules');
const { computeStats, statsByStrategy, strategyResults, performanceReview } = require('./stats');
const S = require('./strategies');
const { chiefSecondOpinion } = require('./ai');
const { fetchSafetyFromRpc, rugcheckErrorText, rpcCall } = require('./safety-rpc');
const tuner = require('./tuner');

const MIN = 60 * 1000;

const ROSTER = {
  CHIEF:       { title: 'Chief', job: 'Receives every report, has the final say on each buy (only if every required agent approved). Optional AI second opinion that can only block.' },
  SCOUT:       { title: 'Scout (discovery)', job: 'Every 15 min discovers Solana coins from DexScreener (token profiles, boosts and search), keeps a watch list of up to 300 base-token mints, drops coins unseen for 6 h. Discovery adds venue-name searches (raydium, meteora, orca, pumpswap...) for established coins. Every 2 min it reads DexScreener profiles, boosts, a short search and ONE GeckoTerminal 5-min trending page (pages rotate; a 429 only skips that page) for the FRESH watch list, resolving every mint-only profile row (still runs while FRESH buying is paused). Per-coin prices come from DexScreener. GeckoTerminal hourly candles are a non-blocking RANGE fallback only, and RANGE is paused.' },
  MARKET:      { title: 'Market Data', job: 'Every 60 s pulls DexScreener for all watched mints (30 per call), keeps the deepest SOL pair and its own 1-min price history (3 h).' },
  TREND:       { title: 'Trend Analyst', job: 'Checks the universe (liquidity, age, volume) and the trend rules (h24, h6).' },
  BOUNCE:      { title: 'Setup Detector', job: 'Runs the test strategies on every coin: pullback, flush rebound and big-coin range (all three paused), fresh pools and breakout (a break arms a pending entry; the next completed 5-min candle must close above the breakout level before the buy). Counts each strategy\'s signals and tags the strategy on the trade. Momentum continuation is retired.' },
  RISK:        { title: 'Risk Manager', job: 'Coin hygiene (6 h re-trade, 3 d after stop loss, mint/ticker rug bans) and SHARED account limits (max 3 open, max SOL in trades, daily stop, REVIEW NEEDED below the review balance) plus each strategy\'s own 3-loss / 3-h pause.' },
  SAFETY:      { title: 'Safety Officer', job: 'RugCheck first (mint & freeze revoked, not rugged, top-10 holders without pools <= 35%). If RugCheck fails, the same facts are read from Solana public RPC, skipping off-curve (PDA) owners. Then the universal rug shield: single non-pool holder cap, falling liquidity, h1/h6 collapse, min age and liquidity. If both fail, veto.' },
  COST:        { title: 'Cost Checker', job: 'Jupiter buy quote for the strategy\'s size then a sell quote for those tokens, right before the paper buy; vetoes if the round trip exceeds the strategy cap or if price impact is above the shield limit.' },
  EXECUTOR:    { title: 'Paper Executor & Exit Monitor', job: 'Books paper buys at the real Jupiter quote, marks open trades (15 s default, 10 s once a trade is at or past +2.5%), applies after-cost exits including an emergency sell if liquidity drops sharply, books paper sells. QUOTE GUARD: a sell quote more than 30% below the DexScreener-implied value is not sold into; it re-quotes every 10 s and exits on it only if, after 60 s, DexScreener liquidity/price also confirm the drop (no rug ban from an unconfirmed quote).' },
  PERFORMANCE: { title: 'Performance Reviewer', job: 'Once per UTC day reviews closed trades and writes plain-English suggestions with numbers. Never changes the CONFIG itself.' },
  TUNER:       { title: 'Tuner', job: 'Once an hour, per strategy: loosens that strategy\'s entry knobs one step if it has had no paper buy in 3 hours, and, since 6 Dec 2026 (t43u), never tightens (every ceiling is the written rule). Each strategy has its own steps and floors. Never touches risk, safety, cost caps, trade size or paper mode.' }
};
const REQUIRED_FOR_BUY = ['TREND', 'BOUNCE', 'RISK', 'SAFETY', 'COST'];

class Desk {
  constructor(state) {
    this.state = state;
    this.startedAt = Date.now();
    this.running = { discovery: false, market: false, mark: false, buy: false, tuner: false };
    if (!state.tuner) state.tuner = { overrides: {}, lastRunAt: null, lastAction: null, history: [] };
    if (!state.tuner.overrides) state.tuner.overrides = {};
    if (!Array.isArray(state.tuner.history)) state.tuner.history = [];
    if (!state.tuner.byStrategy) state.tuner.byStrategy = {};
    for (const k of ['strategyRisk', 'signals', 'freshWatch', 'ranges', 'rangeOwn']) if (!state[k] || typeof state[k] !== 'object') state[k] = {};
    if (!Array.isArray(state.signalsHourly)) state.signalsHourly = [];
    if (!Array.isArray(state.freshAudit)) state.freshAudit = [];
    if (!state.rugBans || typeof state.rugBans !== 'object') state.rugBans = { mints: {}, symbols: {} };
    if (!state.rugBans.mints) state.rugBans.mints = {};
    if (!state.rugBans.symbols) state.rugBans.symbols = {};
    for (const tr of state.closedTrades || []) R.recordRugBan(state, tr, tr.closedAt || Date.now(), CONFIG.entry);
    this.applyTunerResets(Date.now());
    // saved TUNER overrides are re-applied inside the CURRENT floors / ceilings, and the saved values are clamped too
    const clampSaved = (target, ov, knobs) => {
      tuner.applyOverrides(target, ov, knobs);
      for (const kb of knobs) if (Object.prototype.hasOwnProperty.call(ov, kb.path)) ov[kb.path] = tuner.getPath(target, kb.path);
    };
    clampSaved(CONFIG.entry, state.tuner.overrides, CONFIG.tuner.knobs);
    for (const [k, knobs] of Object.entries(CONFIG.tuner.strategyKnobs || {})) {
      const ov = state.tuner.byStrategy[k] && state.tuner.byStrategy[k].overrides;
      if (ov && CONFIG.strategies[k]) clampSaved(CONFIG.strategies[k], ov, knobs);
    }
    if (!state.liqHistory) state.liqHistory = {};
    this.pendingTestStart = !state.test || state.test.id !== CONFIG.test.id;
    for (const [name, info] of Object.entries(ROSTER)) {
      const prev = state.agents[name] || {};
      state.agents[name] = {
        name, title: info.title, job: info.job,
        status: 'idle',
        lastRunAt: prev.lastRunAt || null,
        lastMessage: prev.lastMessage || null,
        runs: prev.runs || 0, approvals: prev.approvals || 0, vetoes: prev.vetoes || 0, errors: prev.errors || 0,
        lastError: prev.lastError || null
      };
    }
    if (this.pendingTestStart) this.startTest(Date.now());
    this.applyManualUnlocks(Date.now());
  }

  // One-shot TUNER reset of ONE strategy (CONFIG.tunerResets): its knobs go back to their floors (the written rules)
  // and its saved overrides are cleared. Recorded in state.tunerResets and never re-applied.
  applyTunerResets(now, list = CONFIG.tunerResets || []) {
    const s = this.state;
    s.tunerResets = s.tunerResets || [];
    for (const u of list) {
      const knobs = u && (CONFIG.tuner.strategyKnobs || {})[u.strategy];
      const target = u && CONFIG.strategies[u.strategy];
      if (!u || !u.id || !knobs || !target) continue;
      if (s.tunerResets.some((x) => x.id === u.id)) continue;
      const rec = s.tuner.byStrategy[u.strategy] || (s.tuner.byStrategy[u.strategy] = { overrides: {}, lastRunAt: null, lastAction: null });
      const before = Object.assign({}, rec.overrides || {});
      rec.overrides = {};
      const after = {};
      for (const kb of knobs) { const v = kb.loosen === 'up' ? kb.max : kb.min; tuner.setPath(target, kb.path, v); after[kb.path] = v; }
      s.tunerResets.push({ id: u.id, strategy: u.strategy, at: new Date(now).toISOString(), before, after, note: u.note || '' });
      this.say('CHIEF', `TUNER reset: ${u.strategy} entry knobs back to the written rules (${Object.entries(after).map(([k, v]) => k + ' ' + v).join(', ')}). Reason: ${u.note || 'manual reset'}. Risk, safety and cost caps unchanged. PAPER only.`,
        { reset: u.id, strategy: u.strategy, before, after }, 'info');
    }
  }

  // One-shot, auditable manual unlock of a strategy's loss-streak pause (CONFIG.manualUnlocks).
  applyManualUnlocks(now, list = CONFIG.manualUnlocks || []) {
    const s = this.state;
    s.manualUnlocks = s.manualUnlocks || [];
    for (const u of list) {
      if (!u || !u.id || !CONFIG.strategies[u.strategy]) continue;
      if (s.manualUnlocks.some((x) => x.id === u.id)) continue;
      if (u.validUntil && now > Date.parse(u.validUntil)) continue;
      const sr = this.stratRisk(u.strategy, now);
      const before = { consecutiveLosses: sr.consecutiveLosses, cooldownUntil: sr.cooldownUntil ? new Date(sr.cooldownUntil).toISOString() : null };
      sr.cooldownUntil = 0; sr.consecutiveLosses = 0;
      s.manualUnlocks.push({ id: u.id, strategy: u.strategy, at: new Date(now).toISOString(), before, note: u.note || '' });
      this.say('CHIEF', `Manual unlock by the user: ${u.strategy} loss-streak pause lifted (was paused until ${before.cooldownUntil || 'not paused'}, loss streak ${before.consecutiveLosses} reset to 0). Shared limits, other strategies and all safety checks unchanged. PAPER only.`,
        { unlock: u.id, strategy: u.strategy, before }, 'info');
    }
  }

  // ---------- 7-day strategy test ----------
  // Every trade that exists before the test starts is tagged legacy and left out of the comparison.
  startTest(now) {
    const s = this.state;
    let legacy = 0;
    for (const t of s.closedTrades) if (!t.legacy) { t.legacy = true; t.legacyNote = 'before test ' + CONFIG.test.id; legacy++; }
    // Open trades are NOT made legacy (that would switch them to the old pullback exits). They finish under their own
    // strategy's (current) exits, are tagged carriedOver, and stay out of the new window (opened before it started).
    let carried = 0;
    for (const t of s.openTrades) if (!t.legacy && !t.carriedOver) { t.carriedOver = s.test ? s.test.id : 'pre-test'; carried++; }
    s.test = { id: CONFIG.test.id, startedAt: now, days: CONFIG.test.days, strategies: CONFIG.test.strategies.slice() };
    s.strategyRisk = {}; s.signals = {}; s.signalsHourly = [];
    s.risk.consecutiveLosses = 0; s.risk.cooldownUntil = 0; // the loss-streak pause is now per strategy
    s.risk.dayPnlSol = 0; // a new test window gets a clean daily stop; earlier closed P&L stays in the wallet and history
    this.pendingTestStart = false;
    this.say('CHIEF', `${CONFIG.test.days}-day test ${CONFIG.test.id} started: ${CONFIG.test.strategies.join(', ')} on ONE ${CONFIG.paper.startBalanceSol} SOL paper wallet (balance now ${R.r4(s.balanceSol)} SOL). Shared limits: max ${CONFIG.risk.maxOpenTrades} open, ${CONFIG.risk.maxSolInTrades} SOL in trades, ${CONFIG.risk.dailyLossLimitSol} SOL daily stop, REVIEW NEEDED below ${CONFIG.risk.reviewBalanceSol} SOL. Earlier trades stay in history (${legacy} tagged legacy) and are left out of this window.${carried ? ` ${carried} open trade(s) carried over: they finish under their strategy's current exits and are not counted in this window.` : ''}`,
      { test: s.test, legacyTrades: legacy, carriedOver: carried }, 'info');
  }

  stratRisk(k, now = Date.now()) {
    const s = this.state;
    const day = store.utcDay(now);
    const sr = s.strategyRisk[k] || (s.strategyRisk[k] = { consecutiveLosses: 0, cooldownUntil: 0, dayPnlSol: 0, day });
    if (sr.day !== day) { sr.day = day; sr.dayPnlSol = 0; }
    return sr;
  }

  stratCfg(k) { return CONFIG.strategies[k] || CONFIG.strategies.pullback; }

  // ---------- plumbing ----------
  save() { store.save(this.state); }

  say(from, text, numbers = null, decision = null, to = null) {
    const s = this.state;
    s.seq = (s.seq || 0) + 1;
    const msg = { id: s.seq, ts: new Date().toISOString(), from, to, text, numbers, decision };
    s.chat.push(msg);
    if (s.chat.length > CONFIG.team.chatKeep) s.chat.splice(0, s.chat.length - CONFIG.team.chatKeep);
    const a = s.agents[from];
    if (a) a.lastMessage = text;
    console.log(`[${msg.ts}] ${from}${to ? ' -> ' + to : ''}: ${text}${decision ? ' [' + decision + ']' : ''}`);
    return msg;
  }

  agent(name, patch) {
    const a = this.state.agents[name];
    Object.assign(a, patch);
    return a;
  }

  agentError(name, err) {
    const a = this.state.agents[name];
    if (!a) return;
    a.errors++; a.lastError = `${new Date().toISOString()} ${err}`; a.status = 'error';
  }

  rollDay(now = Date.now()) {
    const s = this.state;
    const today = store.utcDay(now);
    if (s.risk.day === today) return false;
    const prevDay = s.risk.day;
    const dayTrades = s.closedTrades.filter((t) => store.utcDay(t.closedAt) === prevDay);
    this.runPerformanceReview(dayTrades, `Day ${prevDay} (UTC)`);
    s.risk.day = today;
    s.risk.dayPnlSol = 0;
    this.say('RISK', `New UTC day ${today}: daily P&L reset to 0.`, { day: today }, 'info');
    this.save();
    return true;
  }

  riskSnapshot() {
    const s = this.state;
    // shared desk limits; the loss-streak pause is per strategy (see stratRisk / checkStrategyCooldown)
    return { balanceSol: s.balanceSol, openTrades: s.openTrades, dayPnlSol: s.risk.dayPnlSol, cooldownUntil: 0 };
  }

  // ---------- SCOUT ----------
  async runDiscovery() {
    if (this.running.discovery) return;
    this.running.discovery = true;
    const s = this.state; const cfg = CONFIG.discovery;
    this.agent('SCOUT', { status: 'working', lastRunAt: new Date().toISOString() });
    try {
      const skipMints = new Set(cfg.skipMints);
      const skipRe = new RegExp(cfg.skipSymbolPattern, 'i');
      const now = Date.now();
      let dsOk = 0; let dsFail = 0; let seen = 0; let added = 0; let skipped = 0;
      const addMint = (mint, symbol, name, source, extra = {}) => {
        if (!mint || skipMints.has(mint) || (symbol && skipRe.test(symbol))) { skipped++; return; }
        seen++;
        if (s.freshWatch[mint] && !s.watchlist[mint]) return; // a young graduate held by the FRESH scout stays there (not re-added as "established")
        const w = s.watchlist[mint];
        if (w) {
          w.lastSeen = now;
          if (source && !w.sources.includes(source)) w.sources.push(source);
          if (symbol && !w.symbol) w.symbol = symbol;
          if (extra.pairAddress && !w.pairAddress) w.pairAddress = extra.pairAddress;
          if (extra.buyers1h != null && w.buyers1h == null) w.buyers1h = extra.buyers1h;
        } else {
          s.watchlist[mint] = Object.assign({ mint, symbol: symbol || mint.slice(0, 4), name: name || symbol || '', firstSeen: now, lastSeen: now, sources: [source] }, extra);
          added++;
        }
      };
      const ingestDsPair = (pair, source) => {
        if (!pair || (pair.chainId && pair.chainId !== 'solana')) return;
        if (!pair.baseToken || !pair.quoteToken) return;
        if (pair.quoteToken.address !== SOL_MINT) return;
        addMint(pair.baseToken.address, pair.baseToken.symbol, pair.baseToken.name, source, { pairAddress: pair.pairAddress, dexId: pair.dexId || null });
      };
      const ingestDsToken = (row, source) => {
        if (!row) return;
        const chain = row.chainId || row.chain;
        if (chain && chain !== 'solana') return;
        const mint = row.tokenAddress || row.address || (row.token && (row.token.address || row.token.tokenAddress));
        if (!mint || !chain) return; // require an explicit solana chainId so we do not add off-chain tokens
        addMint(mint, row.symbol || (row.token && row.token.symbol), row.name || (row.token && row.token.name) || '', source);
      };
      for (const item of cfg.dexscreenerLists || []) {
        const res = await fetchJson(item.url);
        if (!res.ok || res.data == null) { dsFail++; this.say('SCOUT', `DexScreener ${item.source} failed: ${res.error || 'bad payload'}`, { url: item.url.replace('https://api.dexscreener.com', '') }, 'error'); continue; }
        dsOk++;
        const rows = Array.isArray(res.data) ? res.data : (res.data.pairs || res.data.tokens || res.data.boosts || []);
        for (const row of rows) {
          if (row && row.baseToken && row.quoteToken) ingestDsPair(row, item.source);
          else ingestDsToken(row, item.source);
        }
      }
      const searchUrl = cfg.dexscreenerSearchUrl || 'https://api.dexscreener.com/latest/dex/search?q={q}';
      for (const q of cfg.dexscreenerSearch || []) {
        const url = searchUrl.replace('{q}', encodeURIComponent(q));
        const res = await fetchJson(url);
        if (!res.ok || res.data == null) { dsFail++; this.say('SCOUT', `DexScreener search failed: ${res.error || 'bad payload'}`, { q }, 'error'); continue; }
        dsOk++;
        const pairs = Array.isArray(res.data.pairs) ? res.data.pairs : (Array.isArray(res.data) ? res.data : []);
        for (const pair of pairs) ingestDsPair(pair, 'ds-search');
      }
      // big-coin seeds (kept even while RANGE is paused; no extra API call; always re-seen)
      for (const [mint, symbol] of cfg.seedMints || []) {
        const w = s.watchlist[mint];
        if (w) { w.lastSeen = now; if (!w.sources.includes('seed')) w.sources.push('seed'); }
        else { s.watchlist[mint] = { mint, symbol, name: symbol, firstSeen: now, lastSeen: now, sources: ['seed'] }; added++; }
      }
      // expire + cap
      let dropped = 0;
      for (const [mint, w] of Object.entries(s.watchlist)) {
        if (now - w.lastSeen > cfg.dropAfterMs && !s.openTrades.some((t) => t.mint === mint)) {
          delete s.watchlist[mint]; delete s.market[mint]; delete s.history[mint]; dropped++;
        }
      }
      const all = Object.values(s.watchlist).sort((a, b) => b.lastSeen - a.lastSeen || a.mint.localeCompare(b.mint));
      if (all.length > cfg.maxWatchlist) {
        for (const w of all.slice(cfg.maxWatchlist)) {
          if (s.openTrades.some((t) => t.mint === w.mint)) continue;
          delete s.watchlist[w.mint]; delete s.market[w.mint]; delete s.history[w.mint]; dropped++;
        }
      }
      s.lastDiscoveryAt = new Date().toISOString();
      const size = Object.keys(s.watchlist).length;
      const allFailed = dsOk === 0 && dsFail > 0;
      this.agent('SCOUT', { status: allFailed ? 'error' : 'idle', runs: s.agents.SCOUT.runs + 1 });
      if (allFailed) this.agentError('SCOUT', 'all discovery calls failed');
      this.say('SCOUT', `Discovery done: DexScreener ${dsOk} ok / ${dsFail} failed, ${seen} tokens seen, ${added} new coins, ${dropped} dropped, ${skipped} SOL/stable/LST skipped. Watch list: ${size}.`,
        { dexscreener: { ok: dsOk, failed: dsFail }, seen, added, dropped, watchlist: size }, 'report', 'CHIEF');
      const ds = rateLine('api.dexscreener.com');
      console.log(`[ds] discovery ok=${ds.ok} fail=${ds.fail} gapMs=${ds.gapMs} backingOff=${ds.backingOff} backoffMsLeft=${ds.backoffMsLeft} lastError=${ds.lastError || 'none'} watchlist=${size}`);
      this.save();
    } catch (e) {
      this.agentError('SCOUT', e.message);
      this.say('SCOUT', `Discovery crashed safely: ${e.message}`, null, 'error');
    } finally {
      this.running.discovery = false;
    }
  }

  // ---------- SCOUT: fresh pools (FRESH strategy) ----------
  // DexScreener lists, a short search and one GT 5-min page every 2 min. Scout even while FRESH is paused
  // so the watchlist stays warm and would-veto audit lines keep being logged; new buys stay off.
  async runFreshDiscovery(now = Date.now()) {
    const fc = CONFIG.strategies.fresh;
    if (!fc || this.running.fresh) return;
    this.running.fresh = true;
    const s = this.state;
    try {
      const skipMints = new Set(CONFIG.discovery.skipMints);
      const skipRe = new RegExp(CONFIG.discovery.skipSymbolPattern, 'i');
      const cc = fc.canonicalPool;
      const lists = fc.freshDsLists || [];
      const searchUrl = (CONFIG.discovery.dexscreenerSearchUrl || 'https://api.dexscreener.com/latest/dex/search?q={q}');
      let dsOk = 0; let dsFail = 0; let added = 0; let notPump = 0; let notGraduate = 0; let resolves = 0; let listed = 0;
      let gtOk = 0; let gtFail = 0; let gtPools = 0; let profileRows = 0; let profileResolved = 0; let demoted = 0;
      const byMint = {};
      // 6 Dec 2026 (t43u): a mint on the main watch list used to be skipped here for good. The main scout adds every
      // profile / boost token (any age) every 15 min, so brand-new graduates were often claimed by the watch list first and
      // then judged as "established" (age < 3 d => rejected) – FRESH never saw them. Now such a mint is only skipped when its
      // own market snapshot shows an old pair; a young one is taken over by FRESH (and leaves the watch list on success).
      const windowMs = (fc.maxPoolAgeMin + 30) * MIN;
      const heldByWatchlist = (mint) => {
        if (!s.watchlist[mint]) return false;
        if (s.openTrades.some((t) => t.mint === mint)) return true;
        const mk = s.market[mint];
        if (!mk || !Number.isFinite(mk.pairCreatedAt)) return false; // no snapshot yet: cannot tell it is established
        return now - mk.pairCreatedAt > windowMs;
      };
      const considerG = (g, source) => {
        if (!g || skipMints.has(g.mint) || skipRe.test(g.symbol)) return;
        if (s.freshWatch[g.mint] || heldByWatchlist(g.mint)) return;
        const prev = byMint[g.mint];
        if (!prev || (g.dsReserveUsd || 0) > (prev.dsReserveUsd || 0)) byMint[g.mint] = Object.assign({}, g, { listedVia: source });
      };
      const considerPair = (pair, source) => considerG(S.freshMintFromDsPair(pair, now, fc, SOL_MINT), source);
      const pendingMints = []; // profile/boost rows with no pair payload yet
      const considerToken = (row, source) => {
        if (!row) return;
        const chain = row.chainId || row.chain;
        if (chain && chain !== 'solana') return;
        const mint = row.tokenAddress || row.address || (row.token && (row.token.address || row.token.tokenAddress));
        if (!mint || s.freshWatch[mint] || byMint[mint] || skipMints.has(mint) || heldByWatchlist(mint)) return;
        if (cc && cc.enabled && !cc.allowOtherPumpSwapPools && !mint.endsWith(cc.mintSuffix)) return; // only pump.fun graduates are traded; saves resolve calls
        const symbol = row.symbol || (row.token && row.token.symbol) || '';
        if (symbol && skipRe.test(symbol)) return;
        pendingMints.push({ mint, symbol, source });
      };
      for (const item of lists) {
        const res = await fetchJson(item.url);
        if (!res.ok || res.data == null) { dsFail++; this.say('SCOUT', `Fresh DexScreener ${item.source} failed: ${res.error || 'bad payload'}`, { url: item.url.replace('https://api.dexscreener.com', '') }, 'error'); continue; }
        dsOk++;
        const rows = Array.isArray(res.data) ? res.data : (res.data.pairs || res.data.tokens || res.data.boosts || []);
        listed += rows.length;
        for (const row of rows) {
          if (row && row.baseToken && row.quoteToken) considerPair(row, item.source);
          else considerToken(row, item.source);
        }
      }
      for (const q of fc.freshSearch || []) {
        const res = await fetchJson(searchUrl.replace('{q}', encodeURIComponent(q)));
        if (!res.ok || res.data == null) { dsFail++; this.say('SCOUT', `Fresh DexScreener search failed: ${res.error || 'bad payload'}`, { q }, 'error'); continue; }
        dsOk++;
        const pairs = Array.isArray(res.data.pairs) ? res.data.pairs : (Array.isArray(res.data) ? res.data : []);
        listed += pairs.length;
        for (const pair of pairs) considerPair(pair, 'ds-search:' + q);
      }
      // One GeckoTerminal 5-min trending page per run (rotating 1..4). Non-blocking: any failure only skips that page.
      if (fc.freshGtEnabled && Array.isArray(fc.freshGtUrls) && fc.freshGtUrls.length) {
        const n = fc.freshGtUrls.length;
        const idx = (Number.isInteger(s.freshGtPage) ? s.freshGtPage : 0) % n;
        s.freshGtPage = (idx + 1) % n;
        const res = await fetchJson(fc.freshGtUrls[idx]);
        const rows = res.ok && res.data && Array.isArray(res.data.data) ? res.data.data : null;
        if (!rows) { gtFail++; }
        else {
          gtOk++; gtPools += rows.length;
          for (const pool of rows) {
            const g = S.freshMintFromGtPool(pool, now, fc, SOL_MINT);
            if (!g || !(g.gtReserveUsd >= fc.minReserveToWatchUsd)) continue;
            considerG({ mint: g.mint, dsPool: g.gtPool, dex: g.dex, symbol: g.symbol, dsPoolCreatedAt: g.gtPoolCreatedAt, dsReserveUsd: g.gtReserveUsd }, 'gt-trending-5m');
          }
        }
      }
      // Profile/boost rows are often mint-only: tokens/v1 batches of 30 fill age + liquidity. ALL rows are resolved now
      // (it used to stop after the first 30; on 6 Dec 30 of 61 rows were never looked at).
      const needAll = pendingMints.filter((x, i, a) => a.findIndex((y) => y.mint === x.mint) === i);
      profileRows = needAll.length;
      const need = needAll.slice(0, fc.maxProfileResolves || 150);
      for (let i = 0; i < need.length; i += CONFIG.market.batchSize) {
        const part = need.slice(i, i + CONFIG.market.batchSize);
        const res = await fetchJson(CONFIG.market.dexscreenerUrl.replace('{mints}', part.map((x) => x.mint).join(',')));
        if (!res.ok || !Array.isArray(res.data)) { dsFail++; continue; }
        dsOk++; profileResolved += part.length;
        const srcByMint = Object.fromEntries(part.map((x) => [x.mint, x.source]));
        for (const pair of res.data) {
          const mint = pair && pair.baseToken && pair.baseToken.address;
          considerPair(pair, srcByMint[mint] || 'ds-tokens');
        }
      }
      for (const g of Object.values(byMint)) {
        if (cc && cc.enabled) {
          if (!g.mint.endsWith(cc.mintSuffix) && !(cc.allowOtherPumpSwapPools && g.dex === 'pumpswap' && g.dsPool)) { notPump++; continue; }
          const neg = (s.freshResolve || (s.freshResolve = {}))[g.mint];
          if (neg && now - neg.at < cc.failCacheMin * MIN) continue;
          if (resolves >= cc.maxResolvesPerRun) break;
          resolves++;
          const r = await this.resolveCanonicalPool(g.mint, now, { dex: g.dex, pool: g.dsPool });
          if (!r.ok) { s.freshResolve[g.mint] = { at: now, reason: r.reason }; notGraduate++; continue; }
          if (s.watchlist[g.mint] && !s.openTrades.some((t) => t.mint === g.mint)) { delete s.watchlist[g.mint]; demoted++; }
          s.freshWatch[g.mint] = { mint: g.mint, quote: SOL_MINT, pool: r.pool, pinned: true, symbol: g.symbol,
            poolCreatedAt: g.dsPool === r.pool ? g.dsPoolCreatedAt : g.dsPoolCreatedAt,
            ageFromCanonical: g.dsPool === r.pool,
            reserveUsd: g.dsPool === r.pool ? g.dsReserveUsd : g.dsReserveUsd,
            kind: r.kind || 'canonical',
            listedVia: g.dsPool === r.pool ? (r.kind === 'other' ? 'pumpswap pool (non-pump mint)' : 'canonical') : `${g.dex || g.listedVia || 'other'} side pool`,
            lpBurnedPct: r.burnedPct, firstSeen: now };
          added++;
          continue;
        }
        if (!s.freshWatch[g.mint]) {
          s.freshWatch[g.mint] = { mint: g.mint, quote: SOL_MINT, pool: g.dsPool, symbol: g.symbol,
            poolCreatedAt: g.dsPoolCreatedAt, reserveUsd: g.dsReserveUsd, listedVia: g.listedVia, firstSeen: now };
          added++;
        }
      }
      if (s.freshResolve) for (const [k, v] of Object.entries(s.freshResolve)) if (now - v.at > (cc && cc.failCacheMin * MIN || 0)) delete s.freshResolve[k];
      s.freshScout = { at: new Date(now).toISOString(), source: 'dexscreener+gt-5m-trending', lists: lists.length, searches: (fc.freshSearch || []).length, pools: listed, added, notPump, notGraduate, resolves, dsOk, dsFail,
        gt: { ok: gtOk, failed: gtFail, pools: gtPools }, profileRows, profileResolved, demoted };
      this.expireFresh(now);
      const ds = rateLine('api.dexscreener.com');
      console.log(`[ds] fresh ok=${ds.ok} fail=${ds.fail} backingOff=${ds.backingOff} added=${added} listed=${listed} notPump=${notPump} notGraduate=${notGraduate} gt_ok=${gtOk} gt_fail=${gtFail} gt_pools=${gtPools} profile_rows=${profileRows} resolved=${profileResolved} demoted=${demoted}`);
      if (added) this.say('SCOUT', `Fresh pools: ${added} new pool(s) added from DexScreener. Fresh watch list: ${Object.keys(s.freshWatch).length}.`, { added, freshWatch: Object.keys(s.freshWatch).length, notPump, notGraduate }, 'report');
    } catch (e) {
      this.agentError('SCOUT', `fresh pools: ${e.message}`);
    } finally {
      this.running.fresh = false;
    }
  }

  // Canonical PumpSwap pool of a pump.fun graduate, verified on-chain: owner PumpSwap, base = mint, quote = WSOL,
  // lp_supply >= minPoolLpSupplyRaw and >= minLockedOrBurnedPct of the LP burned. Seeds the LP-check cache.
  // hint = { dex, pool } from the discovery row. A mint that does not end in "pump" has no canonical pump.fun pool; if the row
  // says the pool is a PumpSwap pool and cc.allowOtherPumpSwapPools is on, THAT pool is verified the same way on-chain
  // (owner = PumpSwap, base = mint, quote = WSOL, >= 90% of the LP burned) and pinned (kind 'other').
  async resolveCanonicalPool(mint, now = Date.now(), hint = null) {
    const fc = CONFIG.strategies.fresh; const lc = fc.lpCheck; const cc = fc.canonicalPool;
    let c = S.canonicalPumpSwapPool(mint, cc, lc, SOL_MINT); let kind = 'canonical';
    if (!c && cc.allowOtherPumpSwapPools && hint && hint.dex === 'pumpswap' && hint.pool) { c = { pool: hint.pool }; kind = 'other'; }
    if (!c) return { ok: false, reason: 'not a pump.fun mint' };
    const acc = await rpcCall(fetchJson, 'getAccountInfo', [c.pool, { encoding: 'base64', commitment: 'confirmed' }]);
    if (!acc.ok) return { ok: false, reason: `RPC: ${acc.error}` };
    const v = acc.result && acc.result.value;
    if (!v) return { ok: false, reason: 'no canonical PumpSwap pool (not graduated)' };
    if (v.owner !== lc.pumpSwapProgram) return { ok: false, reason: 'canonical address not owned by PumpSwap' };
    const pp = S.parsePumpSwapPool(v.data && v.data[0]);
    if (!pp || pp.baseMint !== mint || pp.quoteMint !== SOL_MINT) return { ok: false, reason: 'canonical pool layout / mints do not match' };
    if (BigInt(pp.lpSupply) < BigInt(lc.minPoolLpSupplyRaw)) return { ok: false, reason: 'canonical pool nearly empty' };
    const sup = await rpcCall(fetchJson, 'getTokenSupply', [pp.lpMint, { commitment: 'confirmed' }]);
    if (!sup.ok || !sup.result || !sup.result.value) return { ok: false, reason: `LP mint supply: ${sup.error || 'missing'}` };
    const burned = S.burnedPct(pp.lpSupply, sup.result.value.amount);
    if (!(burned >= lc.minLockedOrBurnedPct)) return { ok: false, reason: `canonical pool only ${R.r2(burned)}% LP burned` };
    const s = this.state; s.lpCache = s.lpCache || {};
    s.lpCache[c.pool] = { at: now, info: { lockedPct: burned, source: 'solana-rpc (LP burned)', poolType: kind === 'canonical' ? 'PumpSwap canonical (pump.fun graduate)' : 'PumpSwap pool (non-pump mint, LP burned, verified on-chain)' } };
    return { ok: true, pool: c.pool, burnedPct: R.r2(burned), kind };
  }

  pinnedPool(mint) {
    const f = this.state.freshWatch[mint];
    if (f && f.pinned) return f.pool;
    const t = this.state.openTrades.find((x) => x.mint === mint && x.pinnedPool);
    return t ? t.pinnedPool : null;
  }

  // Jupiter quote URL pinned to PumpSwap when the mint has a pinned canonical pool
  pinQuoteUrl(url, pool) {
    return pool ? `${url}&dexes=${encodeURIComponent(CONFIG.strategies.fresh.canonicalPool.jupiterDexes)}` : url;
  }

  expireFresh(now = Date.now()) {
    const s = this.state; const fc = CONFIG.strategies.fresh;
    const held = new Set(s.openTrades.map((t) => t.mint));
    for (const [mint, f] of Object.entries(s.freshWatch)) {
      if (held.has(mint)) continue;
      if (now - f.poolCreatedAt > (fc.maxPoolAgeMin + 5) * MIN) {
        delete s.freshWatch[mint];
        if (!s.watchlist[mint]) { delete s.market[mint]; delete s.history[mint]; }
      }
    }
    const list = Object.values(s.freshWatch).sort((a, b) => b.poolCreatedAt - a.poolCreatedAt || a.mint.localeCompare(b.mint));
    for (const f of list.slice(fc.maxFreshWatch)) {
      if (held.has(f.mint)) continue;
      delete s.freshWatch[f.mint];
      if (!s.watchlist[f.mint]) { delete s.market[f.mint]; delete s.history[f.mint]; }
    }
  }

  // ---------- RANGE: 24h high / low from GeckoTerminal hourly candles (max 1 call per market tick) ----------
  async fetchRanges(now = Date.now()) {
    const rc = CONFIG.strategies.range; const s = this.state;
    if (!rc || !rc.enabled) return 0;
    // Skip (do not wait) when GT is backing off or discovery is already waiting: the 15-min scout is more important.
    if (isBackingOff('api.geckoterminal.com') || this.running.discovery) return 0;
    const need = [];
    for (const [mint, m] of Object.entries(s.market)) {
      if (!s.watchlist[mint] || !m || m.stale || !m.pairAddress) continue;
      if (!(m.liquidityUsd >= rc.minLiquidityUsd)) continue;
      const r = s.ranges[mint];
      if (r && now - (r.triedAt || r.at) < rc.rangeRefreshMin * MIN) continue;
      const own = s.rangeOwn[mint] || [];
      if (own.length && now - own[0][0] >= 24 * 60 * MIN) continue; // own buckets already cover 24 h
      need.push({ mint, at: r ? (r.triedAt || r.at) : 0 });
    }
    need.sort((a, b) => a.at - b.at || a.mint.localeCompare(b.mint));
    let done = 0;
    for (const { mint } of need.slice(0, rc.rangeFetchPerTick)) {
      const m = s.market[mint];
      const prev = s.ranges[mint] || {};
      s.ranges[mint] = Object.assign(prev, { triedAt: now });
      const res = await fetchJson(rc.rangeUrl.replace('{pool}', m.pairAddress).replace('{mint}', mint));
      const list = res.ok && res.data && res.data.data && res.data.data.attributes && res.data.data.attributes.ohlcv_list;
      const r = S.rangeFromCandles(list);
      if (r) { Object.assign(s.ranges[mint], r, { at: now, candles: list.length, pool: m.pairAddress }); done++; }
    }
    for (const mint of Object.keys(s.ranges)) if (!s.watchlist[mint]) delete s.ranges[mint];
    for (const mint of Object.keys(s.rangeOwn)) if (!s.watchlist[mint]) delete s.rangeOwn[mint];
    return done;
  }

  // Own hourly high/low buckets from the 1-min samples (kept 25 h) – a 24h range that needs no GeckoTerminal call.
  noteOwnRange(mint, now, price) {
    const s = this.state;
    const own = s.rangeOwn[mint] || (s.rangeOwn[mint] = []);
    const hour = Math.floor(now / (60 * MIN)) * 60 * MIN;
    const last = own[own.length - 1];
    if (last && last[0] === hour) { last[1] = Math.max(last[1], price); last[2] = Math.min(last[2], price); } else own.push([hour, price, price]);
    while (own.length && own[0][0] < now - 25 * 60 * MIN) own.shift();
  }

  // 24h range for the RANGE check: GeckoTerminal hourly candles (if fetched in the last 6 h) merged with the desk's
  // own hourly buckets and samples; or own buckets alone once they cover >= 20 h. Otherwise no range (no trade).
  rangeFor(mint, now = Date.now()) {
    const s = this.state; const rc = CONFIG.strategies.range;
    const r = s.ranges[mint];
    const own = (s.rangeOwn[mint] || []).filter((b) => b[0] >= now - 24 * 60 * MIN);
    const samples = (s.history[mint] || []).map((x) => x[1]);
    const ownHi = Math.max(...own.map((b) => b[1]), ...samples); const ownLo = Math.min(...own.map((b) => b[2]), ...samples);
    const gtOk = r && Number.isFinite(r.high) && Number.isFinite(r.low) && now - r.at <= (rc.gtRangeMaxAgeMin || 360) * MIN;
    if (gtOk) return { high: Math.max(r.high, ownHi), low: Math.min(r.low, ownLo), at: r.at, source: 'geckoterminal+own' };
    const covered = own.length ? (now - own[0][0]) / (60 * MIN) : 0;
    if (covered >= (rc.ownRangeMinHours || 20) && Number.isFinite(ownHi) && Number.isFinite(ownLo)) return { high: ownHi, low: ownLo, at: now, source: 'own' };
    return null;
  }

  // ---------- MARKET ----------
  async runMarket() {
    if (this.running.market) return;
    this.running.market = true;
    const s = this.state; const cfg = CONFIG.market;
    this.agent('MARKET', { status: 'working', lastRunAt: new Date().toISOString() });
    try {
      this.rollDay();
      this.expireFresh();
      const mints = Object.keys(s.watchlist);
      for (const mint of Object.keys(s.freshWatch)) if (!mints.includes(mint)) mints.push(mint);
      for (const t of s.openTrades) if (!mints.includes(t.mint)) mints.push(t.mint);
      let updated = 0; let noSolPair = 0; let failedCalls = 0; let calls = 0;
      for (let i = 0; i < mints.length; i += cfg.batchSize) {
        const batch = mints.slice(i, i + cfg.batchSize);
        calls++;
        const res = await fetchJson(cfg.dexscreenerUrl.replace('{mints}', batch.join(',')));
        if (!res.ok || !Array.isArray(res.data)) { failedCalls++; continue; }
        const best = {};
        const pins = {};
        for (const mint of batch) { const pp = s.watchlist[mint] ? null : this.pinnedPool(mint); if (pp) pins[mint] = pp; }
        const consider = (p) => {
          if (!p || !p.baseToken || !p.quoteToken) return;
          if (p.quoteToken.address !== SOL_MINT) return;
          const mint = p.baseToken.address;
          if (!batch.includes(mint)) return;
          if (pins[mint] && p.pairAddress !== pins[mint]) return; // fresh: only the canonical PumpSwap pool
          const liq = (p.liquidity && Number(p.liquidity.usd)) || 0;
          if (!best[mint] || liq > best[mint].liq) best[mint] = { liq, p };
        };
        for (const p of res.data) consider(p);
        const missingPins = Object.keys(pins).filter((mint) => !best[mint]).map((mint) => pins[mint]);
        if (missingPins.length) {
          calls++;
          const pr = await fetchJson(CONFIG.strategies.fresh.canonicalPool.dexscreenerPairsUrl.replace('{pairs}', missingPins.slice(0, 30).join(',')));
          if (pr.ok && pr.data && Array.isArray(pr.data.pairs)) for (const p of pr.data.pairs) consider(p);
          else failedCalls++;
          // token-pairs/v1 (one mint) if the batch still missed a pinned pool
          const still = Object.keys(pins).filter((mint) => !best[mint]).slice(0, 3);
          const tpUrl = CONFIG.market.dexscreenerTokenPairsUrl;
          for (const mint of still) {
            if (!tpUrl) break;
            calls++;
            const tr = await fetchJson(tpUrl.replace('{mint}', mint));
            const list = tr.ok && (Array.isArray(tr.data) ? tr.data : (tr.data && tr.data.pairs));
            if (Array.isArray(list)) for (const p of list) consider(p);
            else failedCalls++;
          }
        }
        const now = Date.now();
        for (const mint of batch) {
          if (!best[mint]) { noSolPair++; if (s.market[mint]) s.market[mint].stale = true; continue; }
          const p = best[mint].p;
          const n = (x) => (x === undefined || x === null || x === '' ? null : Number(x));
          const snap = {
            mint, symbol: p.baseToken.symbol, name: p.baseToken.name, pairAddress: p.pairAddress, dexId: p.dexId,
            priceNative: n(p.priceNative), priceUsd: n(p.priceUsd),
            liquidityUsd: n(p.liquidity && p.liquidity.usd),
            volume5m: n(p.volume && p.volume.m5), volume1h: n(p.volume && p.volume.h1), volume24h: n(p.volume && p.volume.h24),
            buys5m: n(p.txns && p.txns.m5 && p.txns.m5.buys), sells5m: n(p.txns && p.txns.m5 && p.txns.m5.sells),
            buys1h: n(p.txns && p.txns.h1 && p.txns.h1.buys), sells1h: n(p.txns && p.txns.h1 && p.txns.h1.sells),
            m5: n(p.priceChange && p.priceChange.m5), h1: n(p.priceChange && p.priceChange.h1),
            h6: n(p.priceChange && p.priceChange.h6), h24: n(p.priceChange && p.priceChange.h24),
            pairCreatedAt: n(p.pairCreatedAt), updatedAt: now, stale: false
          };
          s.market[mint] = snap;
          R.recordLiqSample(s.liqHistory, mint, now, snap.liquidityUsd, CONFIG.shield.liqKeepMs, CONFIG.shield.liqSampleGapMs);
          if (s.watchlist[mint] && snap.symbol) s.watchlist[mint].symbol = snap.symbol;
          refreshWatchlistSeen(s.watchlist, mint, snap, now, CONFIG.discovery.keepMinLiquidityUsd);
          const fw = s.freshWatch[mint];
          if (fw && fw.pinned && snap.pairAddress === fw.pool && Number.isFinite(snap.pairCreatedAt)) { fw.poolCreatedAt = snap.pairCreatedAt; fw.ageFromCanonical = true; }
          const buyers = (fw && fw.buyers1h != null) ? fw.buyers1h : (s.watchlist[mint] && s.watchlist[mint].buyers1h);
          if (buyers != null) snap.buyers1h = buyers;
          if (Number.isFinite(snap.priceNative) && snap.priceNative > 0) {
            if (s.watchlist[mint] && snap.liquidityUsd >= (CONFIG.strategies.range.ownRangeMinLiquidityUsd || 0)) this.noteOwnRange(mint, now, snap.priceNative);
            const h = s.history[mint] || (s.history[mint] = []);
            const last = h[h.length - 1];
            if (!last || now - last[0] >= cfg.minSampleGapMs) h.push([now, snap.priceNative]);
            while (h.length && h[0][0] < now - cfg.historyKeepMs) h.shift();
          }
          updated++;
        }
      }
      s.lastMarketAt = new Date().toISOString();
      const ok = failedCalls < calls || calls === 0;
      this.agent('MARKET', { status: ok ? 'idle' : 'error', runs: s.agents.MARKET.runs + 1 });
      if (!ok) this.agentError('MARKET', 'all DexScreener calls failed');
      this.say('MARKET', `Snapshot: ${updated}/${mints.length} coins updated from ${calls} DexScreener calls (${failedCalls} failed), ${noSolPair} without a SOL pair.`,
        { coins: mints.length, updated, calls, failedCalls, noSolPair }, 'report', 'CHIEF');
      this.save();
      await this.backfillHistory();
      this.rangesFetched = await this.fetchRanges();
      await this.scanForEntries();
    } catch (e) {
      this.agentError('MARKET', e.message);
      this.say('MARKET', `Market tick crashed safely: ${e.message}`, null, 'error');
    } finally {
      this.running.market = false;
    }
  }

  // Optional history backfill from GeckoTerminal 1-min candles (priced in SOL) for promising coins.
  async backfillHistory() {
    const bf = CONFIG.historyBackfill; const s = this.state;
    if (!bf.enabled) return;
    if (this.running.discovery || (bf.skipWhenBackingOff && isBackingOff('api.geckoterminal.com'))) {
      const gt = rateLine('api.geckoterminal.com');
      console.log(`[gt] backfill skipped (${this.running.discovery ? 'discovery running' : 'backing off'}) backoffMsLeft=${gt.backoffMsLeft}`);
      return;
    }
    const now = Date.now();
    const need = [];
    for (const [mint, m] of Object.entries(s.market)) {
      if (!m || m.stale || !m.pairAddress) continue;
      if (!s.watchlist[mint]) continue;
      const fl = CONFIG.strategies.flush;
      const flushLike = fl && fl.enabled && m.liquidityUsd >= fl.minLiquidityUsd && Number.isFinite(m.h1) && m.h1 <= -fl.minDropPct * 0.66
        && R.coverageMin(s.history[mint], now, (fl.dropWindowMin + 5) * MIN) < fl.dropWindowMin - 5;
      const u = R.checkUniverse(m, CONFIG.entry, now);
      const pullbackLike = CONFIG.strategies.pullback.enabled && u.pass && m.h24 >= CONFIG.entry.minH24Pct && m.h6 >= CONFIG.entry.minH6Pct
        && R.coverageMin(s.history[mint], now, (CONFIG.entry.trendLookbackMin + 5) * MIN) < CONFIG.entry.trendLookbackMin - CONFIG.entry.lookbackToleranceMin;
      if (!flushLike && !pullbackLike) continue;
      const w = s.watchlist[mint];
      if (w && w.backfillTriedAt && now - w.backfillTriedAt < (bf.retryAfterMs || 90 * MIN)) continue;
      need.push(mint);
    }
    need.sort();
    let done = 0;
    for (const mint of need.slice(0, bf.maxPerTick)) {
      const m = s.market[mint];
      if (s.watchlist[mint]) s.watchlist[mint].backfillTriedAt = now;
      const res = await fetchJson(bf.url.replace('{pool}', m.pairAddress).replace('{mint}', mint));
      const list = res.ok && res.data && res.data.data && res.data.data.attributes && res.data.data.attributes.ohlcv_list;
      if (!Array.isArray(list)) continue;
      const h = s.history[mint] || (s.history[mint] = []);
      const oldestOwn = h.length ? h[0][0] : Infinity;
      const add = list.map((c) => [(Number(c[0]) + 60) * 1000, Number(c[4])])
        .filter(([ts, p]) => ts < oldestOwn - 30 * 1000 && ts >= Date.now() - CONFIG.market.historyKeepMs && Number.isFinite(p) && p > 0)
        .sort((a, b) => a[0] - b[0]);
      s.history[mint] = add.concat(h);
      done++;
    }
    if (done || need.length) {
      const gt = rateLine('api.geckoterminal.com');
      console.log(`[gt] backfill done=${done} waiting=${Math.max(0, need.length - done)} ok=${gt.ok} fail=${gt.fail} backingOff=${gt.backingOff}`);
    }
    if (done) {
      this.say('MARKET', `Backfilled 3-h price history for ${done} uptrending coin(s) from GeckoTerminal 1-min candles (SOL-priced).`, { coins: done, waiting: Math.max(0, need.length - done) }, 'report');
      this.save();
    }
  }

  // ---------- strategy scans (pullback, flush, range, fresh), then CHIEF considers each candidate ----------
  async scanForEntries() {
    const s = this.state; const now = Date.now();
    const on = (k) => CONFIG.strategies[k] && CONFIG.strategies[k].enabled;
    const byStrat = { pullback: [], flush: [], range: [], fresh: [], breakout: [] };
    const univ = { pullback: 0, flush: 0, range: 0, fresh: 0, breakout: 0 };

    // PULLBACK (rules in CONFIG.entry): universe -> trend -> pullback -> bounce
    this.agent('TREND', { status: 'working', lastRunAt: new Date().toISOString() });
    const universe = []; const trending = []; const trendVetoReasons = {};
    for (const [mint, m] of Object.entries(s.market)) {
      if (!s.watchlist[mint] || !m || m.stale) continue;
      const u = R.checkUniverse(m, CONFIG.entry, now);
      if (!u.pass) { const k = u.reason.split(' ')[0]; trendVetoReasons[k] = (trendVetoReasons[k] || 0) + 1; continue; }
      universe.push(mint);
      const t = R.checkTrend(m, s.history[mint], CONFIG.entry, now);
      if (!t.pass) { const k = t.reason.startsWith('no price sample') ? 'no-3h-history' : t.reason.split(' ')[0]; trendVetoReasons[k] = (trendVetoReasons[k] || 0) + 1; continue; }
      trending.push({ mint, universe: u, trend: t });
    }
    univ.pullback = universe.length;
    this.agent('TREND', { status: 'idle', runs: s.agents.TREND.runs + 1 });
    const names = trending.slice(0, 6).map((x) => s.market[x.mint].symbol).join(', ');
    this.say('TREND', `${universe.length} coins in the pullback universe, ${trending.length} in a strong uptrend${names ? ' (' + names + (trending.length > 6 ? ', …' : '') + ')' : ''}.`,
      { universe: universe.length, uptrend: trending.length, rejectedBy: trendVetoReasons }, 'report', 'CHIEF');

    this.agent('BOUNCE', { status: 'working', lastRunAt: new Date().toISOString() });
    let inPullback = 0; let momentumN = 0; const bounceVeto = {};
    for (const c of trending) {
      const m = s.market[c.mint];
      const pb = R.checkPullback(m, s.history[c.mint], CONFIG.entry, now);
      const bo = pb.pass ? R.checkBounce(m, s.history[c.mint], CONFIG.entry, now) : { pass: false, reason: pb.reason, numbers: pb.numbers };
      if (pb.pass) inPullback++;
      if (pb.pass && bo.pass) {
        if (on('pullback')) byStrat.pullback.push(Object.assign(c, { strategy: 'pullback', pullback: pb, bounce: bo, momentum: null }));
        continue;
      }
      const mo = R.checkMomentum(m, s.history[c.mint], CONFIG.entry, now); // retired: CONFIG.entry.momentum.enabled = false
      if (mo.pass) {
        momentumN++;
        byStrat.pullback.push(Object.assign(c, { strategy: 'momentum', pullback: pb, bounce: { pass: true, reason: mo.reason, numbers: mo.numbers }, momentum: mo }));
        continue;
      }
      const k = !pb.pass ? pb.reason.split(' ')[0] : ('no-bounce:' + bo.reason.split(' ')[0]);
      bounceVeto[k] = (bounceVeto[k] || 0) + 1;
    }

    // FLUSH, RANGE (established coins on the watch list) and FRESH (fresh watch list)
    const stageCount = { flush: {}, range: {}, fresh: {}, breakout: {} };
    const note = (k, res) => { stageCount[k][res.stage] = (stageCount[k][res.stage] || 0) + 1; };
    const mk = (k, mint, res) => {
      const shell = { pass: true, reason: res.reason, numbers: res.numbers };
      return { mint, strategy: k, signal: res, universe: shell, trend: shell, pullback: shell, bounce: shell, momentum: null };
    };
    for (const [mint, m] of Object.entries(s.market)) {
      if (!m || m.stale) continue;
      if (s.watchlist[mint]) {
        if (on('flush')) {
          const r = S.checkFlush(m, s.history[mint], CONFIG.strategies.flush, now); note('flush', r);
          if (r.stage !== 'universe') univ.flush++;
          if (r.pass) byStrat.flush.push(mk('flush', mint, r));
        }
        if (on('breakout')) {
          const bc = CONFIG.strategies.breakout;
          const r = S.checkBreakout(m, s.history[mint], bc, now); note('breakout', r);
          if (r.stage !== 'universe') univ.breakout++;
          const pend = s.breakoutPending || (s.breakoutPending = {});
          const st = S.stepBreakoutConfirm(pend[mint] || null, r, s.history[mint], now, bc);
          if (st.pending) pend[mint] = st.pending; else delete pend[mint];
          if (st.event) this.noteBreakoutConfirm(mint, m, st, now);
          if (st.signal) byStrat.breakout.push(mk('breakout', mint, st.signal));
        }
        if (on('range')) {
          const r = S.checkRange(m, s.history[mint], this.rangeFor(mint, now), CONFIG.strategies.range, now); note('range', r);
          if (r.stage !== 'universe') univ.range++;
          if (r.pass) byStrat.range.push(mk('range', mint, r));
        }
      } else if (s.freshWatch[mint]) {
        // Still evaluate FRESH while buying is paused, so would-veto / fake-volume audit lines keep being logged.
        const fw = s.freshWatch[mint]; const ccOn = CONFIG.strategies.fresh.canonicalPool && CONFIG.strategies.fresh.canonicalPool.enabled;
        const r = ccOn && !(fw.pinned && m.pairAddress === fw.pool)
          ? { pass: false, stage: 'universe', reason: 'canonical PumpSwap pool not resolved / not in market data', numbers: {} }
          : S.checkFresh(m, CONFIG.strategies.fresh, now);
        note('fresh', r);
        if (r.stage !== 'universe') univ.fresh++;
        if (r.pass) byStrat.fresh.push(mk('fresh', mint, r));
      }
    }
    const sig = {};
    for (const k of Object.keys(byStrat)) sig[k] = byStrat[k].filter((c) => c.strategy === k).length;
    this.agent('BOUNCE', { status: 'idle', runs: s.agents.BOUNCE.runs + 1 });
    this.say('BOUNCE', `Signals this scan: pullback ${sig.pullback} (${inPullback} in a pullback), flush ${sig.flush}, range ${sig.range}, fresh ${sig.fresh}, breakout ${sig.breakout}.`,
      { signals: sig, inPullback, momentum: momentumN, rejectedBy: bounceVeto, stages: stageCount }, 'report', 'CHIEF');
    this.recordSignals(byStrat, now);
    // gate memory: skip coins / pools that recently failed a gate for a reason that won't change in minutes
    const skipped = { pullback: 0, flush: 0, range: 0, fresh: 0, breakout: 0 };
    const gm = s.gateMemory || (s.gateMemory = {});
    for (const [mint, g] of Object.entries(gm)) if (!(g.until > now)) delete gm[mint];
    for (const k of Object.keys(byStrat)) {
      byStrat[k] = byStrat[k].filter((c) => {
        const g = gm[c.mint];
        const samePool = !g || !g.pool || (s.market[c.mint] && s.market[c.mint].pairAddress === g.pool); // fresh: only while it is still the same pool
        if (g && g.until > now && samePool && g.scope === (k === 'fresh' ? 'fresh' : 'established')) { skipped[k]++; return false; }
        return true;
      });
    }

    // fair order: strategies take turns (rotating start each scan); deepest liquidity first inside a strategy
    s.scanCount = (s.scanCount || 0) + 1;
    const order = Object.keys(byStrat);
    const rot = s.scanCount % order.length;
    const turn = order.slice(rot).concat(order.slice(0, rot));
    for (const k of turn) byStrat[k].sort((a, b) => (s.market[b.mint].liquidityUsd || 0) - (s.market[a.mint].liquidityUsd || 0) || a.mint.localeCompare(b.mint));
    // Paused strategies (FRESH, RANGE) stay out of the 8 buy slots so they cannot crowd out live strategies.
    const buyKeys = turn.filter(on);
    const candidates = [];
    for (let i = 0; buyKeys.some((k) => byStrat[k][i]); i++) for (const k of buyKeys) if (byStrat[k][i]) candidates.push(byStrat[k][i]);
    this.save();

    const pass = { RISK: 0, SAFETY: 0, COST: 0, CHIEF: 0, LP_reject: 0 }; const before = s.closedTrades.length + s.openTrades.length;
    this.scanPass = pass; this.scanLpPools = new Set();
    const maxC = CONFIG.schedule.maxCandidatesPerScan || 8;
    for (const c of candidates.slice(0, maxC)) {
      await this.chiefConsider(c);
    }
    this.scanPass = null;
    if (!on('fresh') && byStrat.fresh.length) await this.auditPausedFresh(byStrat.fresh, now);
    const td = S.testDay(s.test, now);
    s.lastScan = { at: new Date(now).toISOString(), signals: sig, universe: univ, stages: stageCount, considered: Math.min(candidates.length, maxC), skippedKnownFail: skipped,
      passing: Object.fromEntries(Object.entries(byStrat).map(([k, list]) => [k, list.filter((c) => c.strategy === k).map((c) => (s.market[c.mint] && s.market[c.mint].symbol) || c.mint.slice(0, 6))])) };
    // ONE log line per scan
    const watched = Object.keys(s.watchlist).length;
    console.log(`[scan] ${new Date().toISOString()} watched=${watched} fresh_watched=${Object.keys(s.freshWatch).length} ranges=${Object.keys(s.ranges).filter((k) => Number.isFinite(s.ranges[k].high)).length} universe=${universe.length} TREND_pass=${trending.length} PULLBACK_pass=${inPullback} BOUNCE_pass=${sig.pullback} MOMENTUM_pass=${momentumN} SIG pullback=${sig.pullback} flush=${sig.flush} range=${sig.range} fresh=${sig.fresh} breakout=${sig.breakout} UNIV flush=${univ.flush} range=${univ.range} fresh=${univ.fresh} breakout=${univ.breakout} RISK_pass=${pass.RISK} SAFETY_pass=${pass.SAFETY} LP_reject=${pass.LP_reject} LP_pools_rejected=${s.lpRejects && s.lpRejects.pools ? s.lpRejects.uniquePools : 0} SKIP_known_fail=${skipped.pullback + skipped.flush + skipped.range + skipped.fresh + skipped.breakout} COST_pass=${pass.COST} CHIEF_approved=${pass.CHIEF} new_trades=${s.closedTrades.length + s.openTrades.length - before} open=${s.openTrades.length} balance=${R.r4(s.balanceSol)} SOL test=${td ? td.label.replace(/ /g, '_') : 'none'}`);
  }

  // Signals = entry-rule passes before RISK / SAFETY / COST / CHIEF. scanPasses counts every scan a coin passes;
  // episodes counts a coin once each time it starts passing (it did not pass in the previous scan).
  recordSignals(byStrat, now) {
    const s = this.state;
    const hour = new Date(now).toISOString().slice(0, 13);
    let bucket = s.signalsHourly[s.signalsHourly.length - 1];
    if (!bucket || bucket.hour !== hour) { bucket = { hour }; s.signalsHourly.push(bucket); if (s.signalsHourly.length > 24 * 8) s.signalsHourly.splice(0, s.signalsHourly.length - 24 * 8); }
    for (const k of Object.keys(byStrat)) {
      const rec = s.signals[k] || (s.signals[k] = { scanPasses: 0, episodes: 0, passingNow: [], lastSignalAt: null });
      const mints = byStrat[k].filter((c) => c.strategy === k).map((c) => c.mint);
      const prev = new Set(rec.passingNow || []);
      const fresh = mints.filter((m) => !prev.has(m)).length;
      rec.scanPasses += mints.length; rec.episodes += fresh; rec.passingNow = mints;
      if (mints.length) rec.lastSignalAt = new Date(now).toISOString();
      const b = bucket[k] || (bucket[k] = { passes: 0, episodes: 0 });
      b.passes += mints.length; b.episodes += fresh;
    }
  }

  async chiefConsider(c) {
    if (this.running.buy) return;
    this.running.buy = true;
    const s = this.state; const m = s.market[c.mint]; const sym = m.symbol || c.mint.slice(0, 6);
    const reports = [];
    const add = (agent, res, extra = {}) => {
      const r = { agent, decision: res.pass ? 'approve' : 'veto', reason: res.reason, numbers: Object.assign({}, res.numbers, extra) };
      reports.push(r);
      const a = s.agents[agent];
      if (r.decision === 'approve') { a.approvals++; if (this.scanPass && this.scanPass[agent] !== undefined) this.scanPass[agent]++; } else a.vetoes++;
      this.say(agent, `${sym}: ${res.reason}`, r.numbers, r.decision, 'CHIEF');
      return r.decision === 'approve';
    };
    try {
      this.agent('CHIEF', { status: 'working', lastRunAt: new Date().toISOString() });
      const strat = c.strategy || 'pullback';
      const sc = this.stratCfg(strat);
      const size = this.sizeFor(strat, m, c.mint); c.sizeSol = size; // tiered by liquidity where the strategy declares sizeTiers
      if (sc && sc.enabled === false) {
        const rec = { ts: new Date().toISOString(), mint: c.mint, symbol: sym, strategy: strat, decision: 'veto', reason: `${strat} is switched off (open trades still exit normally)`, reports: [] };
        s.decisions.push(rec); if (s.decisions.length > 100) s.decisions.splice(0, s.decisions.length - 100);
        this.say('CHIEF', `NO BUY on ${sym}: ${strat} is switched off. Open trades still exit normally.`, { strategy: strat }, 'veto');
        this.agent('CHIEF', { status: 'idle' });
        this.save();
        return;
      }
      this.say('CHIEF', `Candidate ${sym} (${c.mint.slice(0, 6)}…) passed the ${strat} entry rules. Collecting reports.`, { mint: c.mint, strategy: strat, price: m.priceNative, liquidityUsd: m.liquidityUsd }, 'info');
      let ok;
      if (c.signal) {
        ok = add('TREND', { pass: true, reason: `[${strat}] entry rules passed`, numbers: { strategy: strat, liquidityUsd: m.liquidityUsd } });
        ok = ok && add('BOUNCE', { pass: true, reason: `[${strat}] ${c.signal.reason}`, numbers: c.signal.numbers });
      } else {
        ok = add('TREND', { pass: true, reason: `${c.universe.reason}; ${c.trend.reason}`, numbers: Object.assign({}, c.universe.numbers, c.trend.numbers) });
        ok = ok && add('BOUNCE', { pass: true, reason: `${c.pullback.reason}; ${c.bounce.reason}`, numbers: Object.assign({}, c.pullback.numbers, c.bounce.numbers) });
      }

      // RISK
      this.agent('RISK', { status: 'working', lastRunAt: new Date().toISOString() });
      const now = Date.now();
      const hyg = R.checkHygiene(c.mint, s.coinMemory, s.openTrades, CONFIG.entry, now, { symbol: sym, rugBans: s.rugBans });
      const lim = R.checkRiskLimits(this.riskSnapshot(), CONFIG.risk, size, now);
      const cool = S.checkStrategyCooldown(this.stratRisk(strat, now), now);
      this.agent('RISK', { status: 'idle', runs: s.agents.RISK.runs + 1 });
      ok = ok && add('RISK', hyg.pass && lim.pass && cool.pass ? { pass: true, reason: `hygiene ok, shared account limits ok, ${strat} not paused`, numbers: lim.numbers } : (!hyg.pass ? hyg : (!lim.pass ? lim : cool)));

      // SAFETY
      let safety = null;
      if (ok) {
        this.agent('SAFETY', { status: 'working', lastRunAt: new Date().toISOString() });
        const cached = s.rugcheckCache[c.mint];
        let report = null;
        if (cached && Date.now() - cached.at < CONFIG.safety.cacheMinutes * MIN) report = cached.report;
        else {
          const res = await fetchJson(CONFIG.safety.rugcheckUrl.replace('{mint}', c.mint));
          if (res.ok && res.data) {
            report = R.slimRugcheckReport(res.data, CONFIG.safety);
            report.source = 'rugcheck';
            s.rugcheckCache[c.mint] = { at: Date.now(), report };
            this.say('SAFETY', `${sym}: using RugCheck.`, { source: 'rugcheck' }, 'info');
          } else {
            const rugErr = rugcheckErrorText(res);
            this.agentError('SAFETY', `RugCheck: ${rugErr}`);
            this.say('SAFETY', `${sym}: RugCheck failed (${rugErr}). Trying Solana public RPC.`, { source: 'rugcheck', error: rugErr }, 'error');
            const fb = await fetchSafetyFromRpc(c.mint, fetchJson, CONFIG.safety);
            if (fb.ok && fb.report) {
              report = fb.report;
              s.rugcheckCache[c.mint] = { at: Date.now(), report };
              this.say('SAFETY', `${sym}: using Solana RPC fallback. ${fb.log}`, { source: 'solana-rpc', unknownOwnerCount: report.unknownOwnerCount, pdaExcludedCount: report.pdaExcludedCount }, 'info');
            } else {
              this.agentError('SAFETY', `RPC fallback: ${fb.error}`);
              this.say('SAFETY', `${sym}: Solana RPC fallback failed (${fb.error}).`, { source: 'solana-rpc', error: fb.error }, 'error');
            }
          }
        }
        safety = R.checkSafety(report, CONFIG.safety);
        if (report && report.source) {
          safety.numbers = Object.assign({ source: report.source, unknownOwnerCount: report.unknownOwnerCount || 0, pdaExcludedCount: report.pdaExcludedCount || 0 }, safety.numbers);
          if (safety.pass) safety.reason = `[${report.source}] ${safety.reason}`;
        }
        // FRESH only: the pool's LP must be verifiably locked or burned (strict: unverified = no buy)
        const lc = CONFIG.strategies.fresh.lpCheck;
        if (safety.pass && strat === 'fresh' && lc && lc.enabled) {
          const lp = S.checkLpLock(await this.lpLockInfo(m, report), lc);
          safety.numbers = Object.assign({}, safety.numbers, lp.numbers);
          if (lp.pass) { safety.reason = `${safety.reason}; ${lp.reason}`; this.recordLpOutcome('passed', sym, m.pairAddress, lp.reason); }
          else {
            safety = { pass: false, reason: `LP check: ${lp.reason}`, numbers: safety.numbers };
            this.recordLpOutcome(lp.kind, sym, m.pairAddress, lp.reason);
          }
        }
        // FRESH: log RugCheck insider/risk/creator/mutable/serial fields; vetoes (including serial creator) are on when enforce=true or now >= enforceAfter
        if (strat === 'fresh') {
          const audit = R.extractFreshAudit(report, m, { mint: c.mint, symbol: sym, at: new Date().toISOString(), source: (report && report.source) || (report ? 'rugcheck' : 'none'), pool: (m && m.pairAddress) || null });
          this.recordFreshAudit(audit);
          const vc = (CONFIG.strategies.fresh && CONFIG.strategies.fresh.rugcheckVetoes) || {};
          const verdict = R.checkFreshRugVetoes(audit, vc);
          const fv = audit.fakeVolume || {};
          const ser = audit.serialCreator || {};
          const line = `FRESH audit ${sym}: insiders=${audit.graphInsidersDetected} nets=${audit.insiderNetworks.count}${audit.insiderNetworks.sizes.length ? ' [' + audit.insiderNetworks.sizes.join(',') + ']' : ''} risks=${audit.risks.length ? audit.risks.map((r) => (r.name || '?') + ':' + (r.level || '?')).join(',') : 'none'} creator=${audit.creator ? audit.creator.slice(0, 8) + '…' : 'n/a'} hold=${audit.creatorHoldPct == null ? 'n/a' : audit.creatorHoldPct + '%'} mutable=${audit.mutableMetadata} fakeVol=${fv.txnsPerBuyer != null ? fv.txnsPerBuyer + ' tx/buyer' : (fv.hint ? 'no unique buyers' : 'n/a')} serial=${ser.launches == null ? 'n/a' : ser.launches + ' launches' + (ser.recent7d != null ? ' (' + ser.recent7d + ' in 7d)' : '')}. ${audit.wouldVetoText}${audit.wouldNote && audit.wouldNote.length ? '; ' + audit.wouldNote.join('; ') : ''}`;
          this.say('SAFETY', line, { audit, wouldVeto: audit.wouldVeto, wouldNote: audit.wouldNote, enforce: Boolean(vc.enforce), enforceAfter: vc.enforceAfter || null, active: R.freshRugVetoesActive(CONFIG.strategies.fresh) }, 'info');
          if (R.freshRugVetoesActive(CONFIG.strategies.fresh) && !verdict.pass && safety.pass) {
            safety = { pass: false, reason: `fresh rug checks: ${verdict.reason}`, numbers: Object.assign({}, safety.numbers, { freshVetoes: verdict.reasons }) };
          }
        }
        const sh = R.checkRugShield({
          market: m, report, now, safetyCfg: CONFIG.safety,
          ageDays: (c.universe && c.universe.numbers && c.universe.numbers.ageDays)
            || (c.signal && c.signal.numbers && c.signal.numbers.ageDays) || null,
          poolAgeMin: (c.signal && c.signal.numbers && c.signal.numbers.poolAgeMin) || null,
          liqSamples: (s.liqHistory && s.liqHistory[c.mint]) || []
        }, Object.assign({}, CONFIG.shield, Number.isFinite(sc.shieldMinLiquidityUsd) ? { minLiquidityUsd: sc.shieldMinLiquidityUsd } : {}));
        if (safety) safety.numbers = Object.assign({}, safety.numbers, { shield: sh.numbers });
        if (!sh.pass) {
          safety = { pass: false, reason: `rug shield: ${sh.reason}`, numbers: Object.assign({}, (safety && safety.numbers) || {}, sh.numbers) };
        }
        this.agent('SAFETY', { status: s.agents.SAFETY.status === 'error' && !report ? 'error' : 'idle', runs: s.agents.SAFETY.runs + 1 });
        ok = add('SAFETY', safety);
        if (!safety.pass) this.rememberGateFail(c.mint, strat, safety.reason, now);
      }

      // COST
      let cost = null; let buyQuote = null; let sellQuote = null; let sellOutLamports = null;
      if (ok) {
        this.agent('COST', { status: 'working', lastRunAt: new Date().toISOString() });
        const lamports = Math.round(size * 1e9);
        const pin = strat === 'fresh' ? this.pinnedPool(c.mint) : null; // fresh: quote through the canonical pool only
        const q = (inM, outM, amt) => this.pinQuoteUrl(CONFIG.cost.quoteUrl.replace('{in}', inM).replace('{out}', outM).replace('{amount}', amt).replace('{slippage}', CONFIG.cost.slippageBps), pin);
        let pinFail = null;
        const b = await fetchJson(q(SOL_MINT, c.mint, lamports));
        if (b.ok && b.data && b.data.outAmount && pin && !S.quoteOnlyVia(b.data, pin)) pinFail = 'buy quote does not route through the canonical PumpSwap pool';
        else if (b.ok && b.data && b.data.outAmount) {
          buyQuote = b.data;
          const sq = await fetchJson(q(c.mint, SOL_MINT, b.data.outAmount));
          if (sq.ok && sq.data && sq.data.outAmount && pin && !S.quoteOnlyVia(sq.data, pin)) pinFail = 'sell quote does not route through the canonical PumpSwap pool';
          else if (sq.ok && sq.data && sq.data.outAmount) { sellOutLamports = Number(sq.data.outAmount); sellQuote = sq.data; }
          else this.agentError('COST', `Jupiter sell quote: ${sq.error || 'no outAmount'}`);
        } else this.agentError('COST', `Jupiter buy quote: ${b.error || 'no outAmount'}`);
        const costCfg = Object.assign({}, CONFIG.cost, { maxRoundTripPct: sc.maxRoundTripPct ?? CONFIG.cost.maxRoundTripPct, includeNetworkFeesInRoundTrip: sc.includeNetworkFeesInRoundTrip ?? CONFIG.cost.includeNetworkFeesInRoundTrip });
        cost = pinFail ? { pass: false, reason: pinFail, numbers: { pinnedPool: pin } }
          : R.checkSellRoute(lamports, sellOutLamports, { buy: buyQuote, sell: sellQuote }, CONFIG.shield, costCfg, CONFIG.paper.networkFeeSolPerSwap);
        this.agent('COST', { status: buyQuote && sellOutLamports ? 'idle' : 'error', runs: s.agents.COST.runs + 1 });
        ok = add('COST', cost, buyQuote ? { tokensOut: buyQuote.outAmount, priceImpactPct: buyQuote.priceImpactPct } : {});
      }

      // CHIEF decision on the rules
      let decision = R.chiefDecide(reports, REQUIRED_FOR_BUY);
      let aiNote = null;
      if (decision.decision === 'approve' && CONFIG.ai.enabled) {
        const ai = await chiefSecondOpinion({
          symbol: sym, liquidityUsd: m.liquidityUsd, volume24hUsd: m.volume24h, h24: m.h24, h6: m.h6, h1: m.h1, m5: m.m5,
          strategy: strat, setup: c.signal ? c.signal.reason : undefined,
          pullbackPct: c.pullback && c.pullback.numbers && c.pullback.numbers.pullbackPct, aboveLow15mPct: c.bounce && c.bounce.numbers && c.bounce.numbers.aboveLow15mPct, buys5m: m.buys5m, sells5m: m.sells5m,
          top10HolderPct: safety && safety.numbers.top10HolderPct, roundTripCostPct: cost && cost.numbers.roundTripCostPct, ageDays: c.universe && c.universe.numbers && c.universe.numbers.ageDays
        }, CONFIG.ai, s.ai, store.utcDay(Date.now()));
        aiNote = ai.used ? `AI ${ai.block ? 'BLOCK' : 'ALLOW'}: ${ai.reason}` : ai.reason;
        this.say('CHIEF', `AI second opinion on ${sym}: ${aiNote}`, { aiCallsToday: s.ai.calls, cap: CONFIG.ai.dailyCallCap }, ai.block ? 'veto' : 'info');
        if (ai.block) decision = { decision: 'veto', reason: `Chief AI blocked: ${ai.reason}`, approvedBy: decision.approvedBy, vetoedBy: ['CHIEF-AI'] };
      }
      // final risk re-check right before booking (sells may have run in between; buys are serialised)
      if (decision.decision === 'approve') {
        const lim2 = R.checkRiskLimits(this.riskSnapshot(), CONFIG.risk, size, Date.now());
        if (!lim2.pass) decision = { decision: 'veto', reason: `RISK re-check: ${lim2.reason}`, approvedBy: decision.approvedBy, vetoedBy: ['RISK'] };
      }

      const rec = { ts: new Date().toISOString(), mint: c.mint, symbol: sym, strategy: strat, decision: decision.decision, reason: decision.reason, reports: reports.map((r) => ({ agent: r.agent, decision: r.decision, reason: r.reason })) };
      s.decisions.push(rec); if (s.decisions.length > 100) s.decisions.splice(0, s.decisions.length - 100);
      const chief = s.agents.CHIEF; chief.runs++;
      if (decision.decision === 'approve') {
        chief.approvals++;
        if (this.scanPass) this.scanPass.CHIEF++;
        this.say('CHIEF', `APPROVED paper buy of ${sym}: ${decision.reason}. Waiting ${CONFIG.cost.reQuoteDelayMs / 1000} s, then re-quoting before booking.`, { approvedBy: decision.approvedBy }, 'approve', 'EXECUTOR');
        const fill = await this.reQuoteBeforeBuy(c.mint, sym, buyQuote, size, strat === 'fresh' ? this.pinnedPool(c.mint) : null, this.stratCfg(strat).maxReQuoteTokenGainPct);
        if (fill.cancel) {
          rec.decision = 'cancelled'; rec.reason = fill.reason;
          s.vetoCounts.EXECUTOR = (s.vetoCounts.EXECUTOR || 0) + 1;
          s.agents.EXECUTOR.vetoes++;
          this.say('EXECUTOR', `BUY CANCELLED for ${sym}: ${fill.reason}`, fill.numbers, 'veto', 'CHIEF');
        } else {
          const lim3 = R.checkRiskLimits(this.riskSnapshot(), CONFIG.risk, size, Date.now());
          if (!lim3.pass) {
            rec.decision = 'cancelled'; rec.reason = `RISK re-check after re-quote: ${lim3.reason}`;
            s.vetoCounts.RISK = (s.vetoCounts.RISK || 0) + 1;
            this.say('RISK', `BUY CANCELLED for ${sym}: ${lim3.reason}`, lim3.numbers, 'veto', 'CHIEF');
          } else {
            this.paperBuy(c, m, fill.quote, sellOutLamports * Number(fill.quote.outAmount) / Number(buyQuote.outAmount), reports, decision, aiNote, safety, cost, fill.numbers);
          }
        }
      } else {
        chief.vetoes++;
        for (const v of decision.vetoedBy) s.vetoCounts[v] = (s.vetoCounts[v] || 0) + 1;
        if (!decision.vetoedBy.length) s.vetoCounts.MISSING = (s.vetoCounts.MISSING || 0) + 1;
        this.say('CHIEF', `NO BUY on ${sym}: ${decision.reason}.`, { vetoedBy: decision.vetoedBy }, 'veto');
      }
      this.agent('CHIEF', { status: 'idle' });
      this.save();
    } catch (e) {
      this.agentError('CHIEF', e.message);
      this.say('CHIEF', `Evaluation of ${sym} failed safely (${e.message}) – no buy.`, null, 'veto');
    } finally {
      this.running.buy = false;
    }
  }

  // ---------- SAFETY: LP lock / burn facts for a fresh pool ----------
  // Returns { lockedPct, source, poolType } or { unverified, source, poolType }.
  async lpLockInfo(m, report) {
    const lc = CONFIG.strategies.fresh.lpCheck; const s = this.state;
    const pool = m && m.pairAddress;
    if (!pool) return { unverified: 'pool address missing' };
    const fromRug = S.lpFromRugcheck(report, pool);
    if (fromRug) return fromRug;
    s.lpCache = s.lpCache || {};
    const hit = s.lpCache[pool];
    if (hit && Date.now() - hit.at < lc.cacheSeconds * 1000) return hit.info;
    let info;
    const acc = await rpcCall(fetchJson, 'getAccountInfo', [pool, { encoding: 'base64', commitment: 'confirmed' }]);
    if (!acc.ok || !acc.result || !acc.result.value) info = { unverified: `pool account: ${acc.error || 'not found'}`, source: 'solana-rpc', poolType: m.dexId || 'unknown' };
    else {
      const owner = acc.result.value.owner;
      if (lc.lockedByDesignPrograms[owner]) info = { lockedPct: 100, source: 'program (locked by design)', poolType: lc.lockedByDesignPrograms[owner] };
      else if (owner === lc.pumpSwapProgram) {
        const pp = S.parsePumpSwapPool(acc.result.value.data[0]);
        if (!pp) info = { unverified: 'PumpSwap pool account too short', source: 'solana-rpc', poolType: 'PumpSwap' };
        else if (BigInt(pp.lpSupply) < BigInt(lc.minPoolLpSupplyRaw)) info = { lockedPct: 0, source: 'solana-rpc', poolType: 'PumpSwap (pool nearly empty)' };
        else {
          const sup = await rpcCall(fetchJson, 'getTokenSupply', [pp.lpMint, { commitment: 'confirmed' }]);
          if (!sup.ok || !sup.result || !sup.result.value) info = { unverified: `LP mint supply: ${sup.error || 'missing'}`, source: 'solana-rpc', poolType: 'PumpSwap' };
          else info = { lockedPct: S.burnedPct(pp.lpSupply, sup.result.value.amount), source: 'solana-rpc (LP burned)', poolType: 'PumpSwap' };
        }
      } else info = { unverified: `pool program ${owner.slice(0, 8)}… (${m.dexId || 'unknown DEX'}) is not one we can check on-chain and RugCheck has no LP data`, source: 'solana-rpc', poolType: m.dexId || 'unknown' };
    }
    if (!info.unverified || /not one we can check/.test(info.unverified)) s.lpCache[pool] = { at: Date.now(), info };
    for (const [k, v] of Object.entries(s.lpCache)) if (Date.now() - v.at > 10 * 60 * 1000) delete s.lpCache[k];
    return info;
  }

  // LP check bookkeeping, ONCE per pool: a pool is counted and posted to the team chat the first time it is rejected,
  // and again only when its outcome changes (unverified <-> not_locked, or rejected -> passed). Re-checks of the
  // same pool with the same outcome only bump rawChecks (every LP check that rejected, one per pool per scan).
  lpRejectState() {
    const s = this.state;
    let r = s.lpRejects;
    if (!r || !r.pools) { // migrate the old per-scan counters (total = raw rejections, not unique pools)
      const old = r || {};
      r = s.lpRejects = { uniquePools: 0, notLocked: 0, unverified: 0, laterPassed: 0, rawChecks: old.total || 0,
        uniqueSince: new Date().toISOString(), pools: {}, last: [] };
    }
    return r;
  }

  recordLpOutcome(kind, sym, pool, reason) {
    const r = this.lpRejectState(); const nowIso = new Date().toISOString();
    pool = pool || `unknown:${sym}`;
    const prev = r.pools[pool];
    const bucket = (k) => (k === 'not_locked' ? 'notLocked' : k === 'unverified' ? 'unverified' : 'laterPassed');
    const note = (text, k) => {
      r.last.push({ at: nowIso, coin: sym, pool, kind: k, reason });
      if (r.last.length > 20) r.last.splice(0, r.last.length - 20);
      this.say('SAFETY', text, { pool, kind: k, uniquePoolsRejected: r.uniquePools }, k === 'passed' ? 'info' : 'veto', 'CHIEF');
    };
    if (kind === 'passed') {
      if (!prev || prev.kind === 'passed') return;
      r[bucket(prev.kind)]--; r.laterPassed++;
      Object.assign(prev, { kind, reason, lastAt: nowIso });
      note(`${sym}: FRESH LP check now PASSES for this pool (earlier rejected) – ${reason}`, kind);
      return;
    }
    r.rawChecks++;
    if (this.scanPass && !(this.scanLpPools || (this.scanLpPools = new Set())).has(pool)) { this.scanLpPools.add(pool); this.scanPass.LP_reject++; }
    if (!prev) {
      r.uniquePools++; r[bucket(kind)]++;
      r.pools[pool] = { coin: sym, kind, reason, firstAt: nowIso, lastAt: nowIso, checks: 1 };
      note(`${sym}: FRESH LP check rejected the buy – ${reason}`, kind);
    } else if (prev.kind !== kind) {
      r[bucket(prev.kind)]--; r[bucket(kind)]++;
      Object.assign(prev, { kind, reason, lastAt: nowIso, checks: prev.checks + 1 });
      note(`${sym}: FRESH LP check outcome changed – rejected the buy – ${reason}`, kind);
    } else { prev.lastAt = nowIso; prev.checks++; }
    // keep the per-pool memory small: forget pools not seen for 24 h (their counts stay in the totals)
    const keys = Object.keys(r.pools);
    if (keys.length > 300) for (const k of keys) if (Date.now() - Date.parse(r.pools[k].lastAt) > 24 * 3600e3) delete r.pools[k];
  }

  // Remember a gate failure that won't change minute to minute (see CONFIG.gateMemory).
  rememberGateFail(mint, strat, reason, now = Date.now()) {
    const gc = CONFIG.gateMemory; if (!gc || !gc.enabled) return;
    const s = this.state; const gm = s.gateMemory || (s.gateMemory = {});
    let min = 0; let scope = 'established';
    if (strat === 'fresh') { if (/^LP check: only /.test(reason)) { min = gc.lpNotLockedMin; scope = 'fresh'; } }
    else if (/^top10 |authority NOT revoked/.test(reason)) min = gc.structuralSafetyMin;
    if (!min) return;
    const pool = scope === 'fresh' && s.market[mint] ? s.market[mint].pairAddress || null : null;
    gm[mint] = { until: now + min * MIN, scope, pool, reason: String(reason).slice(0, 140), at: new Date(now).toISOString() };
  }

  lpCheckStatus(sc) {
    const r = this.lpRejectState();
    return {
      enabled: Boolean(sc.lpCheck && sc.lpCheck.enabled), minLockedOrBurnedPct: sc.lpCheck && sc.lpCheck.minLockedOrBurnedPct,
      uniquePoolsRejected: r.uniquePools,          // distinct pools ever rejected (since uniqueSince)
      notLocked: r.notLocked, unverified: r.unverified, // distinct pools by their latest outcome
      laterPassed: r.laterPassed,                  // distinct pools rejected earlier that later passed
      rawRejectedChecks: r.rawChecks,              // every rejecting check, one per pool per scan (includes the old per-scan total)
      total: r.uniquePools,                        // kept for older readers: now = uniquePoolsRejected
      uniqueSince: r.uniqueSince, poolsRemembered: Object.keys(r.pools).length,
      last: r.last                                 // last 20 outcome changes (first rejection / change / later pass)
    };
  }

  // ---------- EXECUTOR: second buy quote, 5 s after the Chief approves ----------
  // The second quote is what the paper buy uses for entry. If it gives more than 1% fewer tokens
  // than the first quote (the one the Cost Checker used), or cannot be fetched, the buy is cancelled.
  // Optional maxGainPct (per strategy): also cancel if the 2nd quote gives MORE than that % extra tokens –
  // the price fell that much in 5 s (a dump in progress), and the scaled entry mark would show a fake gain.
  async reQuoteBeforeBuy(mint, sym, firstQuote, sizeSol = CONFIG.paper.tradeSizeSol, pin = null, maxGainPct = null) {
    const cc = CONFIG.cost;
    await new Promise((r) => setTimeout(r, cc.reQuoteDelayMs));
    const lamports = Math.round(sizeSol * 1e9);
    const url = this.pinQuoteUrl(cc.quoteUrl.replace('{in}', SOL_MINT).replace('{out}', mint).replace('{amount}', lamports).replace('{slippage}', cc.slippageBps), pin);
    const res = await fetchJson(url);
    const first = Number(firstQuote.outAmount);
    if (!res.ok || !res.data || !res.data.outAmount) {
      return { cancel: true, reason: `second Jupiter buy quote failed (${res.error || 'no outAmount'}) – cannot price the entry`, numbers: { firstTokens: first } };
    }
    if (pin && !S.quoteOnlyVia(res.data, pin)) return { cancel: true, reason: 'second buy quote does not route through the canonical PumpSwap pool', numbers: { firstTokens: first } };
    const second = Number(res.data.outAmount);
    const diffPct = (second / first - 1) * 100; // negative = fewer tokens
    const numbers = { firstTokens: first, secondTokens: second, diffPct: R.r2(diffPct), delayMs: cc.reQuoteDelayMs };
    this.say('EXECUTOR', `${sym}: second buy quote after ${cc.reQuoteDelayMs / 1000} s gives ${second} tokens vs ${first} on the first (${R.r2(diffPct)}%).`, numbers, 'info', 'CHIEF');
    if (diffPct < -cc.maxReQuoteTokenLossPct) {
      return { cancel: true, reason: `second quote gives ${R.r2(-diffPct)}% fewer tokens than the first (> ${cc.maxReQuoteTokenLossPct}%) – price moved against us`, numbers };
    }
    if (typeof maxGainPct === 'number' && diffPct > maxGainPct) {
      return { cancel: true, reason: `second quote gives ${R.r2(diffPct)}% more tokens than the first (> ${maxGainPct}%) – price is falling fast`, numbers };
    }
    // fresh sell-side estimate for the entry mark: scale the first sell quote to the new token amount
    return { cancel: false, quote: res.data, numbers };
  }

  // Trade size for a candidate: the strategy's sizeSol, or a smaller tier when liquidity is below a tier's limit.
  sizeFor(strat, m, mint = null) {
    const sc = this.stratCfg(strat) || {};
    let size = sc.sizeSol || CONFIG.paper.tradeSizeSol;
    const fw = mint && strat === 'fresh' ? this.state.freshWatch[mint] : null;
    if (fw && fw.kind === 'other' && Number.isFinite(sc.otherPoolSizeSol) && sc.otherPoolSizeSol < size) size = sc.otherPoolSizeSol;
    const liq = m ? Number(m.liquidityUsd) : NaN;
    for (const t of sc.sizeTiers || []) if (Number.isFinite(liq) && liq < t.ltLiquidityUsd && t.sizeSol < size) size = t.sizeSol;
    return size;
  }

  // ---------- EXECUTOR: paper buy ----------
  paperBuy(c, m, buyQuote, sellOutLamports, reports, decision, aiNote, safety, cost, reQuote) {
    const s = this.state; const now = Date.now();
    const strat = c.strategy || 'pullback';
    const size = c.sizeSol || this.sizeFor(strat, m, c.mint); const fee = CONFIG.paper.networkFeeSolPerSwap;
    const initialSellSol = sellOutLamports / 1e9;
    const sig = (c.signal && c.signal.numbers) || {};
    const pnl = R.afterCostPnl(initialSellSol, size, fee);
    const trade = {
      id: `T${now}-${c.mint.slice(0, 6)}`,
      mint: c.mint, symbol: m.symbol, pairAddress: m.pairAddress,
      pinnedPool: strat === 'fresh' ? this.pinnedPool(c.mint) : undefined,
      openedAt: now, sizeSol: size, buyFeeSol: fee,
      tokensRaw: String(buyQuote.outAmount),
      strategy: strat,
      testId: this.state.test ? this.state.test.id : null,
      partials: [], realisedSol: 0, tokensLeftRaw: String(buyQuote.outAmount), restCostSol: size,
      entry: {
        priceNative: m.priceNative, liquidityUsd: m.liquidityUsd, volume24h: m.volume24h, h24: m.h24, h6: m.h6, h1: m.h1, m5: m.m5,
        strategy: strat,
        vs3hPct: c.trend && c.trend.numbers && c.trend.numbers.vs3hPct, pullbackPct: (c.pullback && c.pullback.numbers && c.pullback.numbers.pullbackPct) || (c.momentum && c.momentum.numbers && c.momentum.numbers.pullbackPct), high2h: c.pullback && c.pullback.numbers && c.pullback.numbers.high2h,
        aboveLow15mPct: (c.bounce && c.bounce.numbers && c.bounce.numbers.aboveLow15mPct) || (c.momentum && c.momentum.numbers && c.momentum.numbers.aboveLow15mPct), buys5m: m.buys5m, sells5m: m.sells5m, volume5m: m.volume5m,
        top10HolderPct: safety && safety.numbers.top10HolderPct, top10RawPct: safety && safety.numbers.top10RawPct, roundTripCostPct: cost && cost.numbers.roundTripCostPct,
        firstQuoteTokens: reQuote && reQuote.firstTokens, reQuoteDiffPct: reQuote && reQuote.diffPct,
        allInCostPct: cost && cost.numbers.allInCostPct, ageDays: c.universe && c.universe.numbers && c.universe.numbers.ageDays, priceImpactPct: buyQuote.priceImpactPct,
        maxRoundTripPct: this.stratCfg(strat).maxRoundTripPct,
        // strategy-specific entry facts (flush / range / fresh)
        dropPct: sig.dropPct, dropLow: sig.dropLow, dropHigh: sig.dropHigh, volumeMultiple: sig.volumeMultiple, aboveLowPct: sig.aboveLowPct, buySellRatio5m: sig.buySellRatio5m,
        rangeHigh: sig.rangeHigh, rangeLow: sig.rangeLow, rangeMid: sig.rangeMid, rangePosPct: sig.rangePosPct, rangeWidthPct: sig.rangeWidthPct,
        poolAgeMin: sig.poolAgeMin, txnsSinceCreation: sig.txnsSinceCreation, buySellRatio: sig.buySellRatio,
        signal: c.signal ? c.signal.reason : null
      },
      approvedBy: decision.approvedBy.concat(['CHIEF']),
      vetoedBy: [],
      aiNote,
      lastQuoteSol: initialSellSol, lastQuoteAt: now,
      pnlSol: pnl.pnlSol, pnlPct: pnl.pnlPct, peakPnlPct: Math.min(pnl.pnlPct, 0), // entry mark is a scaled estimate, not a quote: it must not arm a profit lock
      quoteFailures: 0
    };
    s.openTrades.push(trade);
    s.coinMemory[c.mint] = Object.assign(s.coinMemory[c.mint] || {}, { lastTradeAt: now });
    this.agent('EXECUTOR', { lastRunAt: new Date().toISOString() });
    this.say('EXECUTOR', `PAPER BUY ${m.symbol} [${trade.strategy}]: ${size} SOL -> ${trade.tokensRaw} raw tokens (second Jupiter quote), fee ${fee} SOL. Immediate after-cost P&L ${R.r2(pnl.pnlPct)}%.`,
      { tokensRaw: trade.tokensRaw, roundTripCostPct: trade.entry.roundTripCostPct, open: s.openTrades.length }, 'executed');
    this.save();
  }

  // BREAKOUT confirmation bookkeeping: counters for /api/status and a chat line per event.
  noteBreakoutConfirm(mint, m, st, now) {
    const s = this.state;
    const bc = s.breakoutConfirm || (s.breakoutConfirm = { armed: 0, confirmed: 0, failed: 0, expired: 0, dropped: 0, recent: [] });
    bc[st.event] = (bc[st.event] || 0) + 1;
    const sym = (m && m.symbol) || mint.slice(0, 6);
    const p = st.pending || {};
    const text = st.event === 'armed' ? `${sym}: breakout armed (${p.reason}); buys only if the 5-min candle ending ${new Date(p.confirmAt).toISOString().slice(11, 16)} UTC closes above ${Number(p.level).toPrecision(4)}.`
      : st.event === 'confirmed' ? `${sym}: ${st.signal.reason}.`
      : `${sym}: breakout ${st.event}${st.note ? ' – ' + st.note : ''}; no buy.`;
    bc.recent.unshift({ at: new Date(now).toISOString(), mint, symbol: sym, event: st.event, note: st.event === 'confirmed' ? st.signal.reason : (st.note || (p.reason || null)) });
    if (bc.recent.length > 30) bc.recent.length = 30;
    this.say('BOUNCE', text, { mint, event: st.event }, st.event === 'confirmed' ? 'approve' : 'info', 'CHIEF');
  }

  // QUOTE GUARD bookkeeping: counters + recent events for /api/status, a chat line and a [quote-guard] log line.
  noteQuoteGuard(t, g, quoteSol, dsSol, now, where = 'mark') {
    if (!g || !g.event) return;
    const s = this.state;
    const qg = s.quoteGuard || (s.quoteGuard = { start: 0, cleared: 0, confirmed: 0, unconfirmed: 0, timeout: 0, partialSkipped: 0, recent: [] });
    qg[g.event] = (qg[g.event] || 0) + 1;
    const ev = { at: new Date(now).toISOString(), tradeId: t.id, symbol: t.symbol, mint: t.mint, event: g.event, where,
      quoteSol: R.r4(quoteSol), dsImpliedSol: R.r4(dsSol), gapPct: R.r2(g.gapPct), heldSec: g.heldMs != null ? Math.round(g.heldMs / 1000) : null,
      checks: g.checks || null, liqDropPct: g.liqDropPct ?? null, priceDropPct: g.priceDropPct ?? null };
    qg.recent.unshift(ev);
    const keep = (CONFIG.quoteGuard && CONFIG.quoteGuard.keep) || 50;
    if (qg.recent.length > keep) qg.recent.length = keep;
    const txt = {
      start: `quote ${R.r4(quoteSol)} SOL is ${R.r2(-g.gapPct)}% below the DexScreener-implied ${R.r4(dsSol)} SOL – suspect, not selling into it; re-quoting every 10 s for up to 60 s`,
      cleared: `quote back in line with DexScreener (${R.r2(g.gapPct)}%) after ${ev.heldSec} s – normal exits resume`,
      confirmed: `still ${R.r2(-g.gapPct)}% below after ${ev.heldSec} s and DexScreener confirms (liquidity -${ev.liqDropPct ?? 'n/a'}%, price -${ev.priceDropPct ?? 'n/a'}%${g.shock ? ', LIQ_SHOCK' : ''}) – real drop, exits run on the quote`,
      unconfirmed: `still ${R.r2(-g.gapPct)}% below after ${ev.heldSec} s but DexScreener price/liquidity are healthy – holding, not selling into a bad quote`,
      timeout: `still ${R.r2(-g.gapPct)}% below after ${ev.heldSec} s with no DexScreener confirmation – quote now used, but no rug ban if it exits on it`,
      partialSkipped: `partial-sell quote ${R.r4(quoteSol)} SOL is ${R.r2(-g.gapPct)}% below DexScreener – partial skipped this mark`
    }[g.event] || g.event;
    console.log(`[quote-guard] ${ev.at} ${t.symbol} ${g.event} gap=${ev.gapPct}% quote=${ev.quoteSol} ds=${ev.dsImpliedSol}`);
    this.say('EXECUTOR', `QUOTE_GUARD ${t.symbol}: ${txt}.`, ev, g.event === 'confirmed' || g.event === 'timeout' ? 'error' : 'info');
  }

  // Once current P&L or peak is >= +2.5% (or the strategy's profit lock is armed), quote every 10 s.
  // Other open trades stay on the 15 s gap. The tick itself is 10 s (CONFIG.schedule.markEveryMs).
  needsFastMark(t) {
    if (t.quoteGuard) return true; // suspect quote: re-quote every tick (10 s)
    const minPct = CONFIG.schedule.fastMarkMinPct != null ? CONFIG.schedule.fastMarkMinPct : 2.5;
    const pnl = Number.isFinite(t.pnlPct) ? t.pnlPct : null;
    const peak = Number.isFinite(t.peakPnlPct) ? t.peakPnlPct : null;
    if ((pnl != null && pnl >= minPct) || (peak != null && peak >= minPct)) return true;
    const strat = S.strategyOf(t);
    const cfg = (!t.legacy && strat === 'flush') ? CONFIG.strategies.flush
      : (!t.legacy && strat === 'fresh') ? CONFIG.strategies.fresh
      : (!t.legacy && strat === 'breakout') ? CONFIG.strategies.breakout
      : CONFIG.exits;
    return Boolean(cfg && Number.isFinite(cfg.lockArmPct) && peak != null && peak >= cfg.lockArmPct);
  }

  // ---------- EXECUTOR: mark open trades (10 s tick; 15 s default quote gap, 10 s when fast) ----------
  async runMark() {
    if (this.running.mark) return;
    this.running.mark = true;
    const s = this.state;
    try {
      this.rollDay();
      if (!s.openTrades.length) { this.agent('EXECUTOR', { status: 'idle' }); return; }
      this.agent('EXECUTOR', { status: 'working', lastRunAt: new Date().toISOString() });
      const fee = CONFIG.paper.networkFeeSolPerSwap;
      const slowMs = CONFIG.schedule.markSlowEveryMs || 15 * 1000;
      const started = Date.now();
      for (const t of s.openTrades.slice()) {
        const shock = R.checkEmergencyExit(t, s.market[t.mint], started, CONFIG.shield);
        // lastQuoteAt at entry is a scaled estimate, not a mark-loop quote — always quote at least once.
        if (!shock.exit && !this.needsFastMark(t) && t.lastMarkQuoteAt && (started - t.lastMarkQuoteAt) < slowMs - 50) continue;
        const left = t.tokensLeftRaw || t.tokensRaw; // FRESH trades hold only the rest after a partial sell
        const res = await fetchJson(this.sellQuoteUrl(t.mint, left));
        const now = Date.now();
        let pnlPct = null; let legPct = null;
        if (res.ok && res.data && res.data.outAmount) {
          const sol = Number(res.data.outAmount) / 1e9;
          // QUOTE GUARD: compare with the DexScreener-implied value before the quote can drive any exit or mark.
          const mk = s.market[t.mint];
          const dsOk = mk && !mk.stale;
          const dsSol = dsOk ? S.dsImpliedSol(t, mk.priceNative, left) : null;
          const g = S.quoteGuardStep(t, { quoteSol: sol, dsSol, dsPrice: dsOk ? mk.priceNative : null, dsLiq: dsOk ? mk.liquidityUsd : null, shockExit: shock.exit, now }, CONFIG.quoteGuard || {});
          this.noteQuoteGuard(t, g, sol, dsSol, now);
          if (g.action === 'hold') { t.lastMarkQuoteAt = now; t.suspectQuoteSol = sol; t.quoteFailures = 0; continue; }
          t.suspectQuote = g.action === 'accept'; // exit on an unconfirmed suspect quote -> no rug ban
          if (g.action === 'confirm') t.quoteGuardConfirmed = true;
          const p = S.tradePnl(t, sol, fee);
          t.lastQuoteSol = sol; t.lastQuoteAt = now; t.lastMarkQuoteAt = now; t.pnlSol = p.pnlSol; t.pnlPct = p.pnlPct; t.quoteFailures = 0;
          pnlPct = p.pnlPct;
          if ((t.partials || []).length) legPct = S.restLegPct(t, sol);
        } else {
          t.quoteFailures = (t.quoteFailures || 0) + 1;
          t.lastQuoteError = res.error || 'no outAmount';
          t.lastMarkQuoteAt = now;
          this.say('EXECUTOR', `Sell quote for ${t.symbol} failed (${t.quoteFailures}/${CONFIG.exits.maxQuoteFailures}): ${res.error || 'no outAmount'}`, null, 'error');
        }
        let ex = this.decideExitFor(t, pnlPct, legPct, now);
        if (pnlPct !== null) t.peakPnlPct = Math.max(t.peakPnlPct ?? pnlPct, pnlPct);
        if (legPct !== null) t.legPeakPct = Math.max(t.legPeakPct ?? legPct, legPct);
        if (shock.exit && !(ex && (ex.exit || ex.partial))) ex = shock;
        if (ex && ex.partial) await this.partialSell(t, ex, now);
        else if (ex && ex.exit) this.paperSell(t, ex, now);
      }
      s.lastMarkAt = new Date().toISOString();
      this.agent('EXECUTOR', { status: 'idle', runs: s.agents.EXECUTOR.runs + 1 });
      this.save();
    } catch (e) {
      this.agentError('EXECUTOR', e.message);
      this.say('EXECUTOR', `Mark loop error handled: ${e.message}`, null, 'error');
    } finally {
      this.running.mark = false;
    }
  }

  sellQuoteUrl(mint, amountRaw) {
    return CONFIG.cost.quoteUrl.replace('{in}', mint).replace('{out}', SOL_MINT).replace('{amount}', amountRaw).replace('{slippage}', CONFIG.cost.slippageBps);
  }

  // Each strategy's own exits. Legacy / pullback / momentum trades keep CONFIG.exits.
  decideExitFor(t, pnlPct, legPct, now) {
    const strat = S.strategyOf(t); const mqf = CONFIG.exits.maxQuoteFailures;
    if (!t.legacy && strat === 'flush') return S.decideExitFlush(t, pnlPct, CONFIG.strategies.flush, now, mqf);
    if (!t.legacy && strat === 'range') {
      const m = this.state.market[t.mint];
      return S.decideExitRange(t, pnlPct, CONFIG.strategies.range, now, mqf, m && !m.stale ? m.priceNative : null);
    }
    if (!t.legacy && strat === 'breakout') return S.decideExitBreakout(t, pnlPct, CONFIG.strategies.breakout, now, mqf);
    if (!t.legacy && strat === 'fresh') return S.decideExitFresh(t, pnlPct, legPct, CONFIG.strategies.fresh, now, mqf);
    return R.decideExit(t, pnlPct, CONFIG.exits, now);
  }

  // FRESH: sell half at +15% (own Jupiter sell quote for that half, one network fee), keep the rest.
  async partialSell(t, ex, now) {
    const fc = CONFIG.strategies.fresh; const fee = CONFIG.paper.networkFeeSolPerSwap;
    const left = t.tokensLeftRaw || t.tokensRaw;
    const { part, rest } = S.splitRaw(left, fc.partialFraction);
    const res = await fetchJson(this.sellQuoteUrl(t.mint, part));
    if (!res.ok || !res.data || !res.data.outAmount) {
      this.say('EXECUTOR', `Partial sell quote for ${t.symbol} failed (${res.error || 'no outAmount'}) – will try again on the next mark.`, null, 'error');
      return;
    }
    const sol = Number(res.data.outAmount) / 1e9;
    const mk = this.state.market[t.mint];
    const dsSol = mk && !mk.stale ? S.dsImpliedSol(t, mk.priceNative, part) : null;
    const qc = CONFIG.quoteGuard || {};
    if (qc.enabled && dsSol > 0 && (sol / dsSol - 1) * 100 < -qc.maxBelowDsPct) {
      this.noteQuoteGuard(t, { event: 'partialSkipped', gapPct: (sol / dsSol - 1) * 100 }, sol, dsSol, now, 'partial');
      return;
    }
    t.partials = (t.partials || []).concat([{ at: now, tokensRaw: part, sol, feeSol: fee, note: ex.note }]);
    t.realisedSol = (t.realisedSol || 0) + sol;
    t.tokensLeftRaw = rest;
    t.restCostSol = (t.restCostSol || t.sizeSol) * (1 - fc.partialFraction);
    const restSol = Math.max(0, (t.lastQuoteSol || 0) - sol);
    t.lastQuoteSol = restSol;
    const p = S.tradePnl(t, restSol, fee);
    t.pnlSol = p.pnlSol; t.pnlPct = p.pnlPct;
    t.legPeakPct = S.restLegPct(t, restSol);
    this.say('EXECUTOR', `PAPER PARTIAL SELL ${t.symbol} [fresh]: ${ex.note}. Sold ${part} raw tokens for ${R.r4(sol)} SOL (fee ${fee}); trailing the rest ${fc.trailPoints} points below its peak.`,
      { sol: R.r4(sol), tokensRaw: part, restTokensRaw: rest, pnlPct: R.r2(p.pnlPct) }, 'executed');
    this.save();
  }

  paperSell(t, ex, now) {
    const s = this.state; const fee = CONFIG.paper.networkFeeSolPerSwap;
    // QUOTE_FAILED because Jupiter finds NO ROUTE (liquidity gone, e.g. a pulled pool): the rest can't be sold, so it is
    // booked at 0 SOL. Other quote failures still close at the last good quote.
    if (ex.reason === 'QUOTE_FAILED' && !t.legacy && CONFIG.exits.noRouteBooksZero && /no route|NO_ROUTES/i.test(t.lastQuoteError || '')) {
      t.lastQuoteSol = 0;
      ex = Object.assign({}, ex, { note: `${ex.note.replace(' – closing at last good quote', '')} – Jupiter finds no route (liquidity gone): the rest is booked at 0 SOL` });
    }
    const p = S.tradePnl(t, t.lastQuoteSol, fee); // fresh quote (or last good quote for QUOTE_FAILED) + any partial sells
    const exitSol = p.backSol; // all SOL back from the sell quote(s)
    const closed = Object.assign({}, t, { closedAt: now, exitSol, feesSol: p.feesSol, pnlSol: p.pnlSol, pnlPct: p.pnlPct, exitReason: ex.reason, exitNote: ex.note });
    s.openTrades = s.openTrades.filter((x) => x.id !== t.id);
    s.closedTrades.push(closed);
    s.balanceSol += p.pnlSol;
    // daily P&L counts trades closed on the current UTC day
    if (store.utcDay(now) === s.risk.day) s.risk.dayPnlSol += p.pnlSol;
    const mem = s.coinMemory[t.mint] || (s.coinMemory[t.mint] = {});
    mem.lastTradeAt = now;
    if (ex.reason === 'STOP_LOSS') mem.stopLossAt = now;
    if (t.suspectQuote) {
      this.say('CHIEF', `No rug ban for ${t.symbol || t.mint}: it exited on a Jupiter quote the QUOTE GUARD still flagged as suspect (DexScreener never confirmed the drop).`, { mint: t.mint, reason: ex.reason }, 'info');
    } else if (R.recordRugBan(s, Object.assign({}, t, { pnlPct: p.pnlPct, pnlSol: p.pnlSol, exitReason: ex.reason, exitNote: ex.note }), now, CONFIG.entry)) {
      this.say('CHIEF', `Rug ban: ${t.symbol || t.mint} (${ex.reason}, ${R.r2(p.pnlPct)}%). This mint is banned for good; ticker ${(t.symbol || '').toUpperCase() || 'n/a'} is banned for ${CONFIG.entry.rugBanSymbolDays} days.`, { mint: t.mint, symbol: t.symbol, reason: ex.reason, pnlPct: R.r2(p.pnlPct) }, 'info');
    }
    const strat = S.strategyOf(t);
    let paused = false;
    if (!t.legacy && !t.carriedOver) {
      const sr = this.stratRisk(strat, now);
      sr.dayPnlSol += p.pnlSol;
      paused = S.bookStrategyLoss(sr, p.pnlSol, this.stratCfg(strat), now);
    }
    this.say('EXECUTOR', `PAPER SELL ${t.symbol} [${strat}] [${ex.reason}] ${ex.note}. Exit ${R.r4(exitSol)} SOL, P&L ${R.r4(p.pnlSol)} SOL (${R.r2(p.pnlPct)}%) after fees. Balance ${R.r4(s.balanceSol)} SOL.`,
      { exitSol: R.r4(exitSol), pnlSol: R.r4(p.pnlSol), pnlPct: R.r2(p.pnlPct), heldMin: R.r2((now - t.openedAt) / MIN) }, 'executed');
    if (paused) {
      const sr = this.stratRisk(strat, now); const sc = this.stratCfg(strat);
      this.say('RISK', `${strat}: ${sc.maxConsecutiveLosses} losing trades in a row – no new ${strat} buys until ${new Date(sr.cooldownUntil).toISOString()}. The other strategies keep trading.`, { strategy: strat, cooldownUntil: sr.cooldownUntil }, 'veto');
    }
    if (s.risk.dayPnlSol <= CONFIG.risk.dailyLossLimitSol) this.say('RISK', `Daily loss limit reached (${R.r4(s.risk.dayPnlSol)} SOL). No more buys today (UTC).`, null, 'veto');
    if (s.balanceSol < CONFIG.risk.reviewBalanceSol) this.say('RISK', `REVIEW NEEDED: paper balance ${R.r4(s.balanceSol)} SOL is below ${CONFIG.risk.reviewBalanceSol} SOL. Buying stopped.`, null, 'veto');
    this.save();
  }

  // ---------- PERFORMANCE ----------
  runPerformanceReview(trades, label) {
    const s = this.state;
    this.agent('PERFORMANCE', { status: 'working', lastRunAt: new Date().toISOString() });
    const review = performanceReview(trades, s.closedTrades, CONFIG, s.vetoCounts, label);
    review.at = new Date().toISOString();
    s.reviews.push(review); if (s.reviews.length > 60) s.reviews.splice(0, s.reviews.length - 60);
    this.agent('PERFORMANCE', { status: 'idle', runs: s.agents.PERFORMANCE.runs + 1 });
    this.say('PERFORMANCE', `${label} review: ${review.summary[0]} Suggestion: ${review.suggestions[0]}`, { trades: trades.length }, 'suggest', 'CHIEF');
    return review;
  }

  // ---------- TUNER (hourly, one decision per strategy) ----------
  runTuner(now = Date.now()) {
    if (this.running.tuner) return;
    this.running.tuner = true;
    const s = this.state;
    try {
      if (!CONFIG.tuner.enabled) { this.agent('TUNER', { status: 'idle' }); return; }
      this.agent('TUNER', { status: 'working', lastRunAt: new Date().toISOString() });
      const guard = () => JSON.stringify([CONFIG.cost.maxRoundTripPct, CONFIG.risk, CONFIG.paper, CONFIG.safety.maxTop10HolderPct, CONFIG.mode,
        Object.entries(CONFIG.strategies).map(([k, v]) => [k, v.sizeSol, v.maxRoundTripPct, v.maxConsecutiveLosses, v.lossStreakPauseHours])]);
      const before = guard();
      const since = s.test ? s.test.startedAt : 0;
      const actions = [];
      for (const k of (s.test && s.test.strategies) || CONFIG.test.strategies) {
        if (!CONFIG.strategies[k] || !CONFIG.strategies[k].enabled) {
          const r0 = k !== 'pullback' && s.tuner.byStrategy && s.tuner.byStrategy[k];
          if (r0 && r0.lastAction !== 'disabled') { r0.lastAction = 'disabled'; r0.lastReason = 'strategy disabled – the TUNER does not loosen or tighten it'; r0.lastRunAt = new Date(now).toISOString(); }
          continue;
        }
        const isPb = k === 'pullback';
        const knobs = isPb ? CONFIG.tuner.knobs : (CONFIG.tuner.strategyKnobs || {})[k];
        const target = isPb ? CONFIG.entry : CONFIG.strategies[k];
        if (!knobs || !knobs.length) continue;
        const mine = (t) => S.strategyOf(t) === k && !t.legacy && (!s.test || t.openedAt >= s.test.startedAt);
        const view = { openTrades: s.openTrades.filter(mine), closedTrades: s.closedTrades.filter(mine) };
        const cool = S.checkStrategyCooldown(this.stratRisk(k, now), now);
        // judgeSince: only trades opened at/after this time may drive tightening (old trades stay in results/stats).
        // 'testStart' (or a missing value) uses the current test window so a new setup is judged cleanly.
        const rawJudge = (CONFIG.tuner.judgeSince || {})[k];
        const testIso = s.test && s.test.startedAt ? new Date(s.test.startedAt).toISOString() : null;
        const judgeIso = (!rawJudge || rawJudge === 'testStart') ? testIso : rawJudge;
        const judgeTs = judgeIso ? Date.parse(judgeIso) : 0;
        const tightenClosed = judgeTs ? view.closedTrades.filter((t) => t.openedAt >= judgeTs) : undefined;
        const decision = tuner.decideTuner(view, now, CONFIG.tuner, since, { paused: !cool.pass, tightenClosed });
        if (judgeTs) decision.reason += ` [tightening judged on ${tightenClosed.length} trade(s) since ${judgeIso}]`;
        const rec = isPb ? s.tuner : (s.tuner.byStrategy[k] || (s.tuner.byStrategy[k] = { overrides: {}, lastRunAt: null, lastAction: null }));
        if (!isPb) { rec.lastRunAt = new Date(now).toISOString(); rec.lastAction = decision.action; rec.lastReason = decision.reason; if (judgeTs) { rec.judgeSince = judgeIso; rec.judgedTrades = tightenClosed.length; } }
        actions.push(`${k}:${decision.action}`);
        if (decision.action === 'hold') {
          this.say('TUNER', `[${k}] No change: ${decision.reason}.`, { strategy: k, hoursSinceBuy: decision.hoursSinceBuy === Infinity ? null : R.r2(decision.hoursSinceBuy), avgPct: decision.avgPct }, 'info');
          continue;
        }
        const { changes, overrides } = tuner.takeStep(target, knobs, decision.action);
        tuner.applyOverrides(target, overrides, knobs);
        rec.overrides = isPb ? Object.assign({}, s.tuner.overrides, overrides) : overrides;
        if (!changes.length) {
          this.say('TUNER', `[${k}] Wanted to ${decision.action} (${decision.reason}) but every knob is already at its ${decision.action === 'loosen' ? 'floor' : 'ceiling'}.`, { strategy: k, action: decision.action }, 'info');
        } else {
          const line = changes.map((c) => `${c.path} ${c.from} → ${c.to}`).join(', ');
          this.say('TUNER', `[${k}] ${decision.action === 'loosen' ? 'Loosened' : 'Tightened'} one step: ${line}. Reason: ${decision.reason}.`, { strategy: k, action: decision.action, changes }, 'suggest');
          s.tuner.history.push({ at: new Date(now).toISOString(), strategy: k, action: decision.action, reason: decision.reason, changes });
          if (s.tuner.history.length > 100) s.tuner.history.splice(0, s.tuner.history.length - 100);
        }
      }
      if (guard() !== before) throw new Error('TUNER tried to change a forbidden field — aborted');
      s.tuner.lastRunAt = new Date(now).toISOString();
      s.tuner.lastAction = actions.join(' ') || 'hold';
      this.agent('TUNER', { status: 'idle', runs: s.agents.TUNER.runs + 1 });
      this.save();
    } catch (e) {
      this.agentError('TUNER', e.message);
      this.say('TUNER', `Tuner error handled: ${e.message}`, null, 'error');
    } finally {
      this.running.tuner = false;
    }
  }

  // While FRESH buying is paused: still fetch RugCheck for coins that passed the entry rules and
  // log the would-veto / fake-volume audit lines (no buy, no Jupiter cost quotes).
  async auditPausedFresh(candidates, now = Date.now()) {
    const s = this.state;
    const maxC = CONFIG.schedule.maxCandidatesPerScan || 8;
    const gapMin = (CONFIG.strategies.fresh && CONFIG.strategies.fresh.auditWhilePausedMin) || 15;
    let n = 0;
    for (const c of candidates || []) {
      if (n >= maxC) break;
      const prev = (s.freshAudit || []).find((e) => e.mint === c.mint);
      if (prev && prev.at && Number.isFinite(Date.parse(prev.at)) && now - Date.parse(prev.at) < gapMin * MIN) continue;
      await this.logFreshAuditOnly(c);
      n++;
    }
  }

  async logFreshAuditOnly(c) {
    const s = this.state; const m = s.market[c.mint] || {}; const sym = m.symbol || c.symbol || c.mint.slice(0, 6);
    try {
      const cached = s.rugcheckCache[c.mint];
      let report = null;
      if (cached && Date.now() - cached.at < CONFIG.safety.cacheMinutes * MIN) report = cached.report;
      else {
        const res = await fetchJson(CONFIG.safety.rugcheckUrl.replace('{mint}', c.mint));
        if (res.ok && res.data) {
          report = R.slimRugcheckReport(res.data, CONFIG.safety);
          report.source = 'rugcheck';
          s.rugcheckCache[c.mint] = { at: Date.now(), report };
        } else {
          const fb = await fetchSafetyFromRpc(c.mint, fetchJson, CONFIG.safety);
          if (fb.ok && fb.report) {
            report = fb.report;
            s.rugcheckCache[c.mint] = { at: Date.now(), report };
          }
        }
      }
      const audit = R.extractFreshAudit(report, m, { mint: c.mint, symbol: sym, at: new Date().toISOString(), source: (report && report.source) || (report ? 'rugcheck' : 'none'), pool: m.pairAddress || null, paused: true });
      this.recordFreshAudit(audit);
      const vc = (CONFIG.strategies.fresh && CONFIG.strategies.fresh.rugcheckVetoes) || {};
      const fv = audit.fakeVolume || {};
      const ser = audit.serialCreator || {};
      const line = `FRESH audit ${sym}: insiders=${audit.graphInsidersDetected} nets=${audit.insiderNetworks.count}${audit.insiderNetworks.sizes.length ? ' [' + audit.insiderNetworks.sizes.join(',') + ']' : ''} risks=${audit.risks.length ? audit.risks.map((r) => (r.name || '?') + ':' + (r.level || '?')).join(',') : 'none'} creator=${audit.creator ? audit.creator.slice(0, 8) + '…' : 'n/a'} hold=${audit.creatorHoldPct == null ? 'n/a' : audit.creatorHoldPct + '%'} mutable=${audit.mutableMetadata} fakeVol=${fv.txnsPerBuyer != null ? fv.txnsPerBuyer + ' tx/buyer' : (fv.hint ? 'no unique buyers' : 'n/a')} serial=${ser.launches == null ? 'n/a' : ser.launches + ' launches' + (ser.recent7d != null ? ' (' + ser.recent7d + ' in 7d)' : '')}. ${audit.wouldVetoText}${audit.wouldNote && audit.wouldNote.length ? '; ' + audit.wouldNote.join('; ') : ''} (buying paused)`;
      this.say('SAFETY', line, { audit, wouldVeto: audit.wouldVeto, wouldNote: audit.wouldNote, enforce: Boolean(vc.enforce), enforceAfter: vc.enforceAfter || null, active: R.freshRugVetoesActive(CONFIG.strategies.fresh), paused: true }, 'info');
      this.save();
    } catch (e) {
      this.say('SAFETY', `FRESH audit ${sym} failed safely while paused: ${e.message}`, { mint: c.mint }, 'error');
    }
  }

  recordFreshAudit(entry) {
    const s = this.state;
    s.freshAudit = s.freshAudit || [];
    s.freshAudit.push(entry);
    const keep = (CONFIG.strategies.fresh.rugcheckVetoes && CONFIG.strategies.fresh.rugcheckVetoes.auditKeep) || 200;
    if (s.freshAudit.length > keep) s.freshAudit.splice(0, s.freshAudit.length - keep);
  }

  freshAuditStatus(now = Date.now()) {
    const sc = CONFIG.strategies.fresh || {};
    const vc = sc.rugcheckVetoes || {};
    const entries = this.state.freshAudit || [];
    return {
      sizeSol: sc.sizeSol,
      enforce: Boolean(vc.enforce),
      enforceAfter: vc.enforceAfter || null,
      active: R.freshRugVetoesActive(sc, now),
      count: entries.length,
      entries: entries.slice()
    };
  }

  // Trade-flow watchdog for the review routine: alert if the desk has opened no paper trade for 24 h.
  tradeFlow(now = Date.now()) {
    const s = this.state; const startedAt = s.test && s.test.startedAt || 0;
    const all = s.closedTrades.concat(s.openTrades);
    let last = 0; let n24 = 0; let nWindow = 0;
    for (const t of all) {
      if (t.openedAt > last) last = t.openedAt;
      if (now - t.openedAt <= 24 * 3600e3) n24++;
      if (t.openedAt >= startedAt) nWindow++;
    }
    const since = Math.max(last, startedAt || 0);
    const hours = since ? (now - since) / 3600e3 : null;
    return { lastBuyAt: last ? new Date(last).toISOString() : null, hoursSinceLastBuy: hours == null ? null : R.r2(hours),
      tradesLast24h: n24, tradesInTestWindow: nWindow, zeroTradeHoursAlert: 24, alert: hours != null && hours >= 24,
      note: 'alert = true when 24 h pass with no paper buy (counted from the later of the last buy and the test start)' };
  }

  testStatus(now = Date.now()) {
    const s = this.state; const td = S.testDay(s.test, now);
    if (!s.test) return null;
    return Object.assign({ id: s.test.id, startedAt: new Date(s.test.startedAt).toISOString(), strategies: s.test.strategies,
      legacyTrades: s.closedTrades.filter((t) => t.legacy).length + s.openTrades.filter((t) => t.legacy).length,
      note: 'Legacy trades (before the test) are kept in history but left out of the per-strategy comparison. The desk does not stop after 7 days.' }, td);
  }

  // Per-strategy results on the ONE shared wallet: own P&L, win rate, average after-cost result, signals, pause, TUNER.
  strategyStatus(now = Date.now()) {
    const s = this.state; const today = store.utcDay(now);
    const names = Object.keys(CONFIG.strategies);
    const res = strategyResults(s.closedTrades, s.openTrades, s.test, names, (ts) => store.utcDay(ts) === today);
    const lim = R.checkRiskLimits(this.riskSnapshot(), CONFIG.risk, 0, now);
    const hourly = s.signalsHourly || [];
    for (const k of names) {
      const sc = this.stratCfg(k); const sr = this.stratRisk(k, now); const sig = s.signals[k] || { scanPasses: 0, episodes: 0, passingNow: [] };
      const cool = S.checkStrategyCooldown(sr, now);
      const size = sc.sizeSol || CONFIG.paper.tradeSizeSol;
      const limK = R.checkRiskLimits(this.riskSnapshot(), CONFIG.risk, size, now);
      const lastHour = hourly.length ? hourly[hourly.length - 1] : null;
      Object.assign(res[k], {
        enabled: Boolean(sc.enabled), sizeSol: size, sizeTiers: sc.sizeTiers || null, maxRoundTripPct: sc.maxRoundTripPct,
        risk: { consecutiveLosses: sr.consecutiveLosses, cooldownUntil: sr.cooldownUntil ? new Date(sr.cooldownUntil).toISOString() : null, dayPnlSol: R.r4(sr.dayPnlSol), paused: !cool.pass },
        buying: { allowed: Boolean(sc.enabled) && cool.pass && limK.pass, reason: !sc.enabled ? 'disabled' : (!cool.pass ? cool.reason : limK.reason) },
        signals: { scanPasses: sig.scanPasses, episodes: sig.episodes, passingNow: (sig.passingNow || []).length, lastSignalAt: sig.lastSignalAt || null,
          currentHour: lastHour && lastHour[k] ? Object.assign({ hour: lastHour.hour }, lastHour[k]) : null },
        signalsHourly: hourly.slice(-24).map((b) => ({ hour: b.hour, passes: (b[k] && b[k].passes) || 0, episodes: (b[k] && b[k].episodes) || 0 })),
        lpCheck: k === 'fresh' ? this.lpCheckStatus(sc) : undefined,
        rugcheckVetoes: k === 'fresh' ? { enforce: Boolean(sc.rugcheckVetoes && sc.rugcheckVetoes.enforce), enforceAfter: sc.rugcheckVetoes && sc.rugcheckVetoes.enforceAfter || null, active: R.freshRugVetoesActive(sc, now) } : undefined,
        tuner: k === 'pullback' ? { overrides: s.tuner.overrides || {} } : (s.tuner.byStrategy[k] || { overrides: {} }),
        rules: k === 'pullback' ? { entry: 'CONFIG.entry', exits: CONFIG.exits } : sc
      });
    }
    this.lastShared = { buying: { allowed: lim.pass, reason: lim.reason }, maxOpenTrades: CONFIG.risk.maxOpenTrades, dailyLossLimitSol: CONFIG.risk.dailyLossLimitSol, reviewBalanceSol: CONFIG.risk.reviewBalanceSol, wallet: 'one shared paper wallet' };
    return res;
  }

  // ---------- status for the API ----------
  status() {
    const s = this.state; const now = Date.now();
    const today = store.utcDay(now);
    const inTrades = s.openTrades.reduce((a, t) => a + t.sizeSol, 0);
    const buyFeesOpen = s.openTrades.reduce((a, t) => a + (t.buyFeeSol || 0), 0);
    const openValue = s.openTrades.reduce((a, t) => a + (t.lastQuoteSol || 0) + (t.realisedSol || 0) - CONFIG.paper.networkFeeSolPerSwap * (1 + (t.partials || []).length), 0);
    const cash = s.balanceSol - inTrades - buyFeesOpen;
    const lim = R.checkRiskLimits(this.riskSnapshot(), CONFIG.risk, CONFIG.paper.tradeSizeSol, now);
    const reviewNeeded = s.balanceSol < CONFIG.risk.reviewBalanceSol;
    return {
      mode: 'PAPER',
      paperOnly: 'No private keys, no wallet, no signing, no swaps. Jupiter is used for quotes only.',
      now: new Date(now).toISOString(),
      startedAt: new Date(this.startedAt).toISOString(),
      statePath: store.STATE_PATH,
      wallet: {
        startBalanceSol: s.startBalanceSol,
        balanceSol: R.r4(s.balanceSol),            // realised: start + closed P&L
        cashSol: R.r4(cash),                        // not locked in open trades
        openTradesValueSol: R.r4(openValue),        // live sell-quote value minus sell fee
        equitySol: R.r4(cash + openValue),          // what you'd have if everything were sold now
        totalPnlSol: R.r4(s.balanceSol - s.startBalanceSol)
      },
      reviewNeeded,
      banner: reviewNeeded ? 'REVIEW NEEDED' : null,
      buying: { allowed: lim.pass, reason: lim.reason },
      risk: { day: s.risk.day, dayPnlSol: R.r4(s.risk.dayPnlSol), consecutiveLosses: s.risk.consecutiveLosses, cooldownUntil: s.risk.cooldownUntil ? new Date(s.risk.cooldownUntil).toISOString() : null },
      watchlistSize: Object.keys(s.watchlist).length,
      lastScan: { discovery: s.lastDiscoveryAt, market: s.lastMarketAt, mark: s.lastMarkAt },
      // 2026-12-01: 'lastScan' is overwritten further down by the strategy scan, so the page showed
      // 'last scan never'. The scan times are also sent under their own name.
      scanTimes: { discovery: s.lastDiscoveryAt, market: s.lastMarketAt, mark: s.lastMarkAt },
      openTrades: s.openTrades.map((t) => ({
        id: t.id, coin: t.symbol, mint: t.mint, openedAt: new Date(t.openedAt).toISOString(), minutesHeld: R.r2((now - t.openedAt) / MIN),
        sizeSol: t.sizeSol, liveSellQuoteSol: R.r4(t.lastQuoteSol), lastQuoteAt: new Date(t.lastQuoteAt).toISOString(),
        pnlSol: R.r4(t.pnlSol), pnlPct: R.r2(t.pnlPct), peakPnlPct: R.r2(t.peakPnlPct), quoteFailures: t.quoteFailures,
        roundTripCostPct: t.entry && t.entry.roundTripCostPct, strategy: t.strategy || (t.entry && t.entry.strategy) || 'pullback', approvedBy: t.approvedBy,
        legacy: Boolean(t.legacy), partials: (t.partials || []).length, realisedSol: R.r4(t.realisedSol || 0),
        carriedOver: t.carriedOver || null, quoteGuard: t.quoteGuard ? { sinceIso: new Date(t.quoteGuard.since).toISOString(), checks: t.quoteGuard.checks, firstGapPct: t.quoteGuard.firstGapPct } : null
      })),
      teamChat: s.chat.slice(-CONFIG.team.chatShow).reverse(),
      agents: Object.values(s.agents),
      stats: {
        today: computeStats(s.closedTrades.filter((t) => store.utcDay(t.closedAt) === today)),
        allTime: computeStats(s.closedTrades),
        byStrategy: {
          today: statsByStrategy(s.closedTrades.filter((t) => store.utcDay(t.closedAt) === today)),
          allTime: statsByStrategy(s.closedTrades)
        }
      },
      recentDecisions: s.decisions.slice(-10).reverse(),
      vetoCounts: s.vetoCounts,
      latestReview: s.reviews[s.reviews.length - 1] || null,
      ai: { enabled: CONFIG.ai.enabled, agent: CONFIG.ai.agent, model: CONFIG.ai.enabled ? CONFIG.ai.model : null, callsToday: s.ai.day === today ? s.ai.calls : 0, dailyCap: CONFIG.ai.dailyCallCap, failures: s.ai.failures, blocks: s.ai.blocks },
      sources: sourceStatus(),
      tuner: { lastRunAt: s.tuner && s.tuner.lastRunAt, lastAction: s.tuner && s.tuner.lastAction, overrides: (s.tuner && s.tuner.overrides) || {}, byStrategy: (s.tuner && s.tuner.byStrategy) || {}, history: ((s.tuner && s.tuner.history) || []).slice(-5) },
      test: this.testStatus(now),
      strategies: this.strategyStatus(now),
      strategyShared: this.lastShared || null,
      lastScan: s.lastScan || null,
      tradeFlow: this.tradeFlow(now),
      quoteGuard: Object.assign({ config: CONFIG.quoteGuard || null, active: s.openTrades.filter((t) => t.quoteGuard).map((t) => ({ id: t.id, symbol: t.symbol, sinceIso: new Date(t.quoteGuard.since).toISOString(), checks: t.quoteGuard.checks, firstGapPct: t.quoteGuard.firstGapPct, accepted: Boolean(t.quoteGuard.accepted) })) },
        s.quoteGuard || { start: 0, cleared: 0, confirmed: 0, unconfirmed: 0, timeout: 0, partialSkipped: 0, recent: [] }),
      breakoutConfirm: Object.assign({ confirmCandleMin: CONFIG.strategies.breakout.confirmCandleMin || null, pending: Object.entries(s.breakoutPending || {}).map(([mint, p]) => ({ mint, symbol: s.market[mint] && s.market[mint].symbol, level: p.level, confirmAtIso: new Date(p.confirmAt).toISOString() })) },
        s.breakoutConfirm || { armed: 0, confirmed: 0, failed: 0, expired: 0, dropped: 0, recent: [] }),
      freshScout: s.freshScout || null, // last FRESH scout run: GT page, pools seen, canonical graduates added, skips
      freshAudit: (() => { const a = this.freshAuditStatus(now); return { sizeSol: a.sizeSol, enforce: a.enforce, enforceAfter: a.enforceAfter, active: a.active, count: a.count, entries: a.entries.slice(-10).reverse() }; })(),
      config: CONFIG
    };
  }
}

// Keep a coin on the watch list past dropAfterMs while it is still priced at/above keepMinLiquidityUsd.
function refreshWatchlistSeen(watchlist, mint, snap, now, minLiq) {
  if (!watchlist || !watchlist[mint] || !snap) return false;
  if (!Number.isFinite(minLiq) || !Number.isFinite(snap.liquidityUsd) || snap.liquidityUsd < minLiq) return false;
  watchlist[mint].lastSeen = now;
  return true;
}

module.exports = { Desk, ROSTER, REQUIRED_FOR_BUY, refreshWatchlistSeen };
