'use strict';
/**
 * The ONE shared fetch helper.
 *  - 10 s timeout (configurable per call for the AI agent only)
 *  - retry once on network error / 5xx / timeout
 *  - on HTTP 429 the whole host backs off for 60 s (calls during backoff fail fast,
 *    or, with opts.waitOnBackoff, wait the 60 s out and retry once)
 *  - per-host minimum gap between calls (GeckoTerminal: 2.5 s)
 *  - NEVER throws: always resolves to { ok, status, data, error }
 * GET to public data/quote endpoints, optional xAI chat, and read-only JSON-RPC
 * POST to Solana public RPC (account/supply queries only). No transaction or swap code.
 */
const { CONFIG } = require('./config');

const hostState = new Map(); // host -> { backoffUntil, nextSlot, ok, fail, lastError, lastOkAt, lastErrorAt }
let onSourceUpdate = null;

function setSourceListener(fn) { onSourceUpdate = fn; }

function hostOf(url) {
  try { return new URL(url).host; } catch { return 'invalid'; }
}

function hs(host) {
  if (!hostState.has(host)) {
    hostState.set(host, { backoffUntil: 0, nextSlot: 0, ok: 0, fail: 0, lastError: null, lastOkAt: null, lastErrorAt: null, last429At: null });
  }
  return hostState.get(host);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Reserve a time slot so calls to one host are spaced by hostGapMs (serialised).
async function waitForSlot(host) {
  const gap = (CONFIG.http.hostGapMs && CONFIG.http.hostGapMs[host]) || 0;
  const s = hs(host);
  const now = Date.now();
  const slot = Math.max(now, s.nextSlot);
  s.nextSlot = slot + gap;
  if (slot > now) await sleep(slot - now);
}

function report(host) {
  if (onSourceUpdate) {
    try { onSourceUpdate(host, sourceStatus()[host]); } catch { /* never crash */ }
  }
}

async function fetchJson(url, opts = {}) {
  const host = hostOf(url);
  const s = hs(host);
  const timeoutMs = opts.timeoutMs || CONFIG.http.timeoutMs;
  const retries = opts.retries === undefined ? CONFIG.http.retries : opts.retries;
  const fetchFn = opts.fetchImpl || globalThis.fetch;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (Date.now() < s.backoffUntil && opts.waitOnBackoff) {
      // +2 ms so setTimeout slop cannot leave us still inside the window (the next
      // check would otherwise fail-fast as "backing off")
      await sleep(Math.max(0, s.backoffUntil - Date.now()) + 2);
    }
    if (Date.now() < s.backoffUntil) {
      return { ok: false, status: 429, data: null, error: `backing off after HTTP 429 until ${new Date(s.backoffUntil).toISOString()}` };
    }
    await waitForSlot(host);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, {
        method: opts.method || 'GET',
        headers: Object.assign({ accept: 'application/json', 'user-agent': 'solana-memecoin-desk-paper/2.0' }, opts.headers || {}),
        body: opts.body,
        signal: ctrl.signal
      });
      // NB: the timer stays armed until the BODY is read too – a server that sends headers and then stalls
      // used to hang the caller (and the whole market loop) for minutes.
      if (res.status === 429) {
        clearTimeout(timer);
        s.backoffUntil = Date.now() + CONFIG.http.backoff429Ms;
        s.fail++; s.lastError = 'HTTP 429 (rate limited) – backing off 60 s'; s.lastErrorAt = Date.now(); s.last429At = Date.now();
        report(host);
        if (opts.waitOnBackoff && attempt < retries) continue; // retry once after the back-off
        return { ok: false, status: 429, data: null, error: s.lastError };
      }
      if (!res.ok) {
        let data = null;
        try { data = await res.json(); } catch { /* ignore */ }
        clearTimeout(timer);
        const body = data && (typeof data.error === 'string' ? data.error : data.message || (typeof data.error === 'object' ? JSON.stringify(data.error).slice(0, 180) : ''));
        const err = body ? `HTTP ${res.status}: ${body}` : `HTTP ${res.status}`;
        if (res.status >= 500 && attempt < retries) { await sleep(CONFIG.http.retryDelayMs); continue; }
        s.fail++; s.lastError = err; s.lastErrorAt = Date.now(); report(host);
        return { ok: false, status: res.status, data, error: err };
      }
      let data;
      try { data = await res.json(); } catch (e) {
        clearTimeout(timer);
        const why = ctrl.signal.aborted ? `timeout after ${timeoutMs} ms (reading the body)` : 'invalid JSON';
        if (attempt < retries) { await sleep(CONFIG.http.retryDelayMs); continue; }
        s.fail++; s.lastError = why; s.lastErrorAt = Date.now(); report(host);
        return { ok: false, status: res.status, data: null, error: why };
      }
      clearTimeout(timer);
      s.ok++; s.lastOkAt = Date.now(); report(host);
      return { ok: true, status: res.status, data, error: null };
    } catch (e) {
      clearTimeout(timer);
      const err = e && e.name === 'AbortError' ? `timeout after ${timeoutMs} ms` : `network error: ${(e && e.message) || e}`;
      if (attempt < retries) { await sleep(CONFIG.http.retryDelayMs); continue; }
      s.fail++; s.lastError = err; s.lastErrorAt = Date.now(); report(host);
      return { ok: false, status: 0, data: null, error: err };
    }
  }
  return { ok: false, status: 0, data: null, error: 'unreachable' };
}

function sourceStatus() {
  const out = {};
  for (const [host, s] of hostState.entries()) {
    out[host] = {
      okCalls: s.ok,
      failedCalls: s.fail,
      lastOkAt: s.lastOkAt ? new Date(s.lastOkAt).toISOString() : null,
      lastErrorAt: s.lastErrorAt ? new Date(s.lastErrorAt).toISOString() : null,
      lastError: s.lastError,
      backingOff: Date.now() < s.backoffUntil,
      backoffUntil: s.backoffUntil > Date.now() ? new Date(s.backoffUntil).toISOString() : null
    };
  }
  return out;
}

function _resetForTests() { hostState.clear(); }

function rateLine(host) {
  const s = hs(host);
  const windowMs = 60 * 1000;
  return {
    host,
    ok: s.ok,
    fail: s.fail,
    lastError: s.lastError,
    backingOff: Date.now() < s.backoffUntil,
    backoffMsLeft: Math.max(0, s.backoffUntil - Date.now()),
    gapMs: (CONFIG.http.hostGapMs || {})[host] || 0
  };
}

function isBackingOff(urlOrHost) {
  const host = urlOrHost.includes('://') ? hostOf(urlOrHost) : urlOrHost;
  return Date.now() < hs(host).backoffUntil;
}

module.exports = { fetchJson, sourceStatus, setSourceListener, rateLine, isBackingOff, _resetForTests };

