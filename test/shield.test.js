'use strict';
// Universal rug shield: unit checks + a replay of the desk's recorded entries.
const test = require('node:test');
const assert = require('node:assert/strict');
const { CONFIG } = require('../src/config');
const R = require('../src/rules');

const SH = CONFIG.shield;
const SAFE = CONFIG.safety;
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);

function holders(rows) {
  return rows.map((r) => (typeof r === 'number' ? { address: 'H' + r, pct: r, insider: false } : r));
}
function report(list, extra = {}) {
  return Object.assign({ mintAuthority: null, freezeAuthority: null, rugged: false, topHolders: holders(list) }, extra);
}

function shield(input) {
  return R.checkRugShield(Object.assign({ now: NOW, safetyCfg: SAFE }, input), SH);
}

test('shield: a single non-pool holder above 20% is vetoed; a pool-labelled 99% is not', () => {
  const whale = shield({
    market: { liquidityUsd: 200000, h1: 10, h6: 10, pairCreatedAt: NOW - 20 * 60000 },
    report: report([
      { address: 'Whale111', pct: 99.9, insider: false },
      { address: 'Dust2222', pct: 0.05, insider: false }
    ])
  });
  assert.equal(whale.pass, false);
  assert.match(whale.reason, /single non-pool holder 99\.9%/);

  const poolish = shield({
    market: { liquidityUsd: 200000, h1: 10, h6: 10, pairCreatedAt: NOW - 20 * 60000 },
    report: report(
      [
        { address: 'Pool1111', owner: 'AmmOwner', pct: 98.8, insider: false },
        { address: 'User2222', pct: 1.12, insider: false }
      ],
      { knownAccounts: { Pool1111: { type: 'AMM', name: 'PumpSwap' } }, markets: [{ pubkey: 'Pool1111' }] }
    )
  });
  assert.equal(poolish.pass, true, poolish.reason);
  assert.equal(poolish.numbers.maxNonPoolHolderPct, 1.12);
});

test('shield: falling liquidity over 15 min or 1 h is vetoed; missing history is not', () => {
  const now = NOW;
  const hist = [[now - 15 * 60000, 200000], [now - 60000, 140000]];
  const drop = shield({ market: { liquidityUsd: 140000, h1: 2, h6: 2, pairCreatedAt: now - 2 * 86400000 }, ageDays: 40, liqSamples: hist, now });
  assert.equal(drop.pass, false);
  assert.match(drop.reason, /liquidity down 30% over ~15 min/);

  const ok = shield({ market: { liquidityUsd: 140000, h1: 2, h6: 2, pairCreatedAt: now - 2 * 86400000 }, ageDays: 40, now });
  assert.equal(ok.pass, true, ok.reason);
});

test('shield: h1 or h6 collapse of 30%+ is vetoed', () => {
  const a = shield({ market: { liquidityUsd: 200000, h1: -30, h6: -10 }, ageDays: 5 });
  assert.equal(a.pass, false);
  assert.match(a.reason, /h1 -30% collapsed/);
  const b = shield({ market: { liquidityUsd: 200000, h1: -10, h6: -63.1 }, ageDays: 5 });
  assert.equal(b.pass, false);
  assert.match(b.reason, /h6 -63.1% collapsed/);
  const c = shield({ market: { liquidityUsd: 200000, h1: -14.7, h6: -24.14 }, ageDays: 40 });
  assert.equal(c.pass, true, c.reason);
});

test('shield: liquidity and age floors', () => {
  const thin = shield({ market: { liquidityUsd: 55996, h1: 100, h6: 100, pairCreatedAt: NOW - 20 * 60000 } });
  assert.equal(thin.pass, false);
  assert.match(thin.reason, /liquidity \$55996 < \$80000/);
  const young = shield({ market: { liquidityUsd: 100000, h1: 100, h6: 100, pairCreatedAt: NOW - 8.8 * 60000 } });
  assert.equal(young.pass, false);
  assert.match(young.reason, /pool age 8.8 min < 15 min/);
  const shortLived = shield({ market: { liquidityUsd: 400000, h1: -10, h6: -10 }, ageDays: 2.42 });
  assert.equal(shortLived.pass, false);
  assert.match(shortLived.reason, /age 2.42 d < 3 d/);
});

test('sell-route: high price impact or a dust recover is vetoed; a normal quote passes', () => {
  const fee = CONFIG.paper.networkFeeSolPerSwap;
  const buy = 50_000_000;
  const costCfg = Object.assign({}, CONFIG.cost, { maxRoundTripPct: 2.5, includeNetworkFeesInRoundTrip: true });
  const good = R.checkSellRoute(buy, Math.round(buy * 0.99), { buy: { priceImpactPct: '0.4' }, sell: { priceImpactPct: 0.5 } }, SH, costCfg, fee);
  assert.equal(good.pass, true, good.reason);
  const impact = R.checkSellRoute(buy, Math.round(buy * 0.99), { buy: { priceImpactPct: 0.4 }, sell: { priceImpactPct: 12 } }, SH, costCfg, fee);
  assert.equal(impact.pass, false);
  assert.match(impact.reason, /sell price impact 12% > 8%/);
  const dust = R.checkSellRoute(buy, Math.round(buy * 0.5), { buy: { priceImpactPct: 0.2 }, sell: { priceImpactPct: 0.2 } }, SH, costCfg, fee);
  assert.equal(dust.pass, false);
  assert.match(dust.reason, /round trip|recovers/);
});

test('emergency exit: a 40% liquidity drop vs entry fires LIQ_SHOCK; a 20% dip does not', () => {
  const t = { entry: { liquidityUsd: 137261 } };
  const hit = R.checkEmergencyExit(t, { liquidityUsd: 70000 }, NOW, SH);
  assert.equal(hit.exit, true);
  assert.equal(hit.reason, 'LIQ_SHOCK');
  const ok = R.checkEmergencyExit(t, { liquidityUsd: 120000 }, NOW, SH);
  assert.equal(ok.exit, false);
});

// Replay of recorded entry features from /api/trades.csv (test window starting 29 Nov 2026).
// Holder reports are reconstructed from the saved top-10 figures, except where a later
// RugCheck snapshot (or the QI investigation) showed a concentrated wallet.
test('replay: the shield would have blocked QI#1 (99.9% holder), ACR, NVIDIA and 黑马币, and still allowed Warren, QI#2 and mihao', () => {
  const replay = [];
  const run = (name, expectPass, input, also) => {
    const r = shield(input);
    replay.push({ name, expectPass, pass: r.pass, reason: r.reason });
    assert.equal(r.pass, expectPass, `${name}: expected pass=${expectPass}, got ${r.pass} (${r.reason})`);
    if (also) also(r);
  };

  // QI#1 recorded snapshot was thin (top10 raw 4.65% / 3.01% without pools) and would have
  // passed the floors. The investigation found a 99.9% wallet — that is the holder the rule is for.
  run('QI#1 with 99.9% non-pool holder', false, {
    market: { liquidityUsd: 137261.87, h1: 15131, h6: 15131, pairCreatedAt: NOW - 26.85 * 60000 },
    report: report([{ address: 'QiWhale', pct: 99.9 }, { address: 'Dust', pct: 0.05 }])
  }, (r) => assert.match(r.reason, /single non-pool holder 99\.9%/));

  // Honesty check: the numbers we actually stored at the buy would NOT have tripped the holder rule.
  run('QI#1 recorded top-10 only (no 99.9% row)', true, {
    market: { liquidityUsd: 137261.87, h1: 15131, h6: 15131, pairCreatedAt: NOW - 26.85 * 60000 },
    report: report([{ address: 'A', pct: 3.01 }, { address: 'B', pct: 1.64 }])
  });

  run('ACR', false, {
    market: { liquidityUsd: 482146.61, h1: -69.93, h6: -63.1 },
    ageDays: 2.42,
    report: report([{ address: 'A', pct: 1.23 }])
  }, (r) => {
    assert.match(r.reason, /h1 -69.93% collapsed/);
    assert.match(r.reason, /age 2.42 d < 3 d/);
  });

  run('NVIDIA', false, {
    market: { liquidityUsd: 55996.36, h1: 332, h6: 332, pairCreatedAt: NOW - 14.01 * 60000 },
    report: report([{ address: 'A', pct: 12.31 }])
  }, (r) => {
    assert.match(r.reason, /liquidity \$55996 < \$80000/);
    assert.match(r.reason, /pool age 14.01 min < 15 min/);
  });

  run('黑马币', false, {
    market: { liquidityUsd: 37957.25, h1: 53.31, h6: 53.31, pairCreatedAt: NOW - 8.8 * 60000 },
    report: report([{ address: 'A', pct: 5.6 }])
  }, (r) => {
    assert.match(r.reason, /liquidity \$37957 < \$80000/);
    assert.match(r.reason, /pool age 8.8 min < 15 min/);
  });

  // Two ~50% wallets, as RugCheck showed later — also a holder veto.
  run('黑马币 later 50/50 holders', false, {
    market: { liquidityUsd: 100000, h1: 53.31, h6: 53.31, pairCreatedAt: NOW - 20 * 60000 },
    report: report([{ address: 'A', pct: 49.97 }, { address: 'B', pct: 49.97 }])
  }, (r) => assert.match(r.reason, /single non-pool holder 49.97%/));

  run('Warren', true, {
    market: { liquidityUsd: 96055.72, h1: 6007, h6: 6007, pairCreatedAt: NOW - 15.49 * 60000 },
    report: report([
      { address: 'PoolW', pct: 2.59, insider: false }, // already excluded in the saved "without pools" figure
      { address: 'UserW', pct: 4.14, insider: false }
    ])
  });

  run('QI#2', true, {
    market: { liquidityUsd: 140911.42, h1: 14740, h6: 14740, pairCreatedAt: NOW - 22.14 * 60000 },
    report: report([{ address: 'A', pct: 0.48 }, { address: 'B', pct: 1.66 }])
  });

  run('mihao +5.23% flush', true, {
    market: { liquidityUsd: 179138.91, h1: -14.7, h6: -24.14 },
    ageDays: 40.27,
    report: report([
      { address: 'L', pct: 3.41 }, { address: 'A', pct: 3.19 }, { address: 'B', pct: 3.08 },
      { address: 'C', pct: 2.28 }, { address: 'D', pct: 2.13 }, { address: 'E', pct: 1.87 },
      { address: 'F', pct: 1.46 }, { address: 'G', pct: 1.25 }, { address: 'H', pct: 1.20 },
      { address: 'I', pct: 5.61 }
    ])
  });
});
