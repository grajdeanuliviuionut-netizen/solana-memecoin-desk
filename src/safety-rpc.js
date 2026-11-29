'use strict';
/**
 * Read-only Solana RPC fallback for the Safety Officer when RugCheck fails.
 * Uses getAccountInfo / getTokenLargestAccounts / getTokenSupply / getMultipleAccounts
 * through the shared fetch helper. No keys, no signing, no transactions.
 */
const { isOnCurve } = require('./oncurve');
const { r2 } = require('./rules');

const DEFAULT_RPC = 'https://api.mainnet-beta.solana.com';

function rpcUrl() {
  return process.env.SOLANA_RPC_URL || DEFAULT_RPC;
}

function rpcErrorText(res) {
  if (!res) return 'no response';
  const d = res.data;
  const fromBody = d && d.error && (d.error.message || (typeof d.error === 'string' ? d.error : JSON.stringify(d.error)));
  return [res.error, fromBody].filter(Boolean).join(' – ') || 'rpc failed';
}

async function rpcCall(fetchJson, method, params) {
  const res = await fetchJson(rpcUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  });
  if (!res.ok || !res.data || res.data.error || res.data.result === undefined) {
    return { ok: false, error: rpcErrorText(res), result: null };
  }
  return { ok: true, error: null, result: res.data.result };
}

function parsedInfo(account) {
  return account && account.data && account.data.parsed && account.data.parsed.info;
}

/**
 * Build a Safety report from public RPC, excluding token accounts whose OWNER
 * is off-curve (a PDA: pools, curves, lockers). Unknown owners are kept in the
 * top-10 (conservative) and counted.
 *
 * Returns { ok, error, report } — report is shaped for checkSafety().
 */
async function fetchSafetyFromRpc(mint, fetchJson, cfg = {}) {
  const holderList = cfg.holderListLength || 20;
  const topN = cfg.topHoldersCount || 10;

  const mintAcc = await rpcCall(fetchJson, 'getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  if (!mintAcc.ok) return { ok: false, error: `getAccountInfo: ${mintAcc.error}`, report: null };
  if (!mintAcc.result || !mintAcc.result.value) return { ok: false, error: 'getAccountInfo: mint account not found', report: null };
  const info = parsedInfo(mintAcc.result.value);
  if (!info) return { ok: false, error: 'getAccountInfo: mint is not a parsed token mint', report: null };

  const supplyRes = await rpcCall(fetchJson, 'getTokenSupply', [mint, { commitment: 'confirmed' }]);
  if (!supplyRes.ok || !supplyRes.result || !supplyRes.result.value) {
    return { ok: false, error: `getTokenSupply: ${supplyRes.error || 'missing value'}`, report: null };
  }
  const supply = Number(supplyRes.result.value.amount);
  if (!Number.isFinite(supply) || supply <= 0) return { ok: false, error: 'getTokenSupply: supply is zero or invalid', report: null };

  const large = await rpcCall(fetchJson, 'getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]);
  if (!large.ok || !large.result || !Array.isArray(large.result.value)) {
    return { ok: false, error: `getTokenLargestAccounts: ${large.error || 'missing value'}`, report: null };
  }
  const accounts = large.result.value.slice(0, holderList);
  const addrs = accounts.map((a) => a.address);
  const owners = {};
  let unknownOwnerCount = 0;
  if (addrs.length) {
    const multi = await rpcCall(fetchJson, 'getMultipleAccounts', [addrs, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    if (!multi.ok || !multi.result || !Array.isArray(multi.result.value)) {
      return { ok: false, error: `getMultipleAccounts: ${multi.error || 'missing value'}`, report: null };
    }
    multi.result.value.forEach((acc, i) => {
      const parsed = parsedInfo(acc);
      const owner = parsed && parsed.owner;
      if (typeof owner === 'string' && owner) owners[addrs[i]] = owner;
      else unknownOwnerCount++;
    });
  }

  let pdaExcludedCount = 0;
  const holders = [];
  for (const a of accounts) {
    const owner = owners[a.address] || null;
    const amount = Number(a.amount);
    const pct = Number.isFinite(amount) ? (amount / supply) * 100 : 0;
    if (owner && !isOnCurve(owner)) {
      pdaExcludedCount++;
      continue; // pool / curve / locker PDA
    }
    if (!owner) unknownOwnerCount = unknownOwnerCount; // already counted
    holders.push({ address: a.address, owner, pct, insider: false });
  }

  const report = {
    source: 'solana-rpc',
    mintAuthority: info.mintAuthority || null,
    freezeAuthority: info.freezeAuthority || null,
    rugged: false,
    topHolders: holders,
    unknownOwnerCount,
    pdaExcludedCount,
    supply
  };
  return {
    ok: true,
    error: null,
    report,
    log: `rpc top10 raw-listed ${accounts.length}, excluded ${pdaExcludedCount} PDA owners, ${unknownOwnerCount} unknown owners; first-${Math.min(topN, holders.length)} remaining share ${r2(holders.slice(0, topN).reduce((s, h) => s + (Number(h.pct) || 0), 0))}%`
  };
}

function rugcheckErrorText(res) {
  if (!res) return 'no response';
  const d = res.data;
  let body = '';
  if (d && typeof d === 'object') {
    body = typeof d.error === 'string' ? d.error : (d.message || JSON.stringify(d).slice(0, 200));
  }
  return [res.error, body].filter(Boolean).join(' – ') || 'RugCheck failed';
}

module.exports = { fetchSafetyFromRpc, rugcheckErrorText, rpcUrl, rpcCall, isOnCurve: require('./oncurve').isOnCurve };
