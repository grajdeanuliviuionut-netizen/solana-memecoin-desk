'use strict';
// Live connectivity check (read-only): one call to each data source using the same helper and rules.
// It opens no trades and touches no state file. Usage: npm run probe
const { CONFIG, SOL_MINT } = require('../src/config');
const { fetchJson } = require('../src/http');
const R = require('../src/rules');

(async () => {
  const mint = process.argv[2] || 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm'; // WIF by default
  const g = await fetchJson(CONFIG.discovery.trendingUrl);
  console.log('GeckoTerminal trending:', g.ok ? `${g.data.data.length} pools` : g.error);
  const d = await fetchJson(CONFIG.market.dexscreenerUrl.replace('{mints}', mint));
  const pairs = d.ok ? d.data.filter((p) => p.quoteToken && p.quoteToken.address === SOL_MINT) : [];
  console.log('DexScreener:', d.ok ? `${d.data.length} pairs, ${pairs.length} SOL-quoted` : d.error);
  const rc = await fetchJson(CONFIG.safety.rugcheckUrl.replace('{mint}', mint));
  console.log('RugCheck:', rc.ok ? R.checkSafety(rc.data, CONFIG.safety) : rc.error);
  const q = (i, o, a) => CONFIG.cost.quoteUrl.replace('{in}', i).replace('{out}', o).replace('{amount}', a).replace('{slippage}', CONFIG.cost.slippageBps);
  const b = await fetchJson(q(SOL_MINT, mint, 1e8));
  const s = b.ok ? await fetchJson(q(mint, SOL_MINT, b.data.outAmount)) : null;
  console.log('Jupiter round trip (0.1 SOL):', b.ok && s && s.ok ? R.checkCost(1e8, Number(s.data.outAmount), CONFIG.cost, CONFIG.paper.networkFeeSolPerSwap) : (b.error || (s && s.error)));
})();
