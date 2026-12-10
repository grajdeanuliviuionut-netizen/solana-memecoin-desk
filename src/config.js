'use strict';
/**
 * CONFIG — every rule and number the bot uses lives here.
 * The bot NEVER changes these values by itself. Edit this file (and restart)
 * to change a rule. The Performance agent only *suggests* changes.
 */
const SOL_MINT = 'So11111111111111111111111111111111111111112';

const CONFIG = {
  mode: 'PAPER', // informational; there is no live mode in this codebase

  paper: {
    startBalanceSol: 2.0,        // paper wallet starting balance
    tradeSizeSol: 0.1,           // SOL spent per paper buy
    networkFeeSolPerSwap: 0.0001 // added for every simulated swap (buy and sell)
  },

  schedule: {
    discoveryEveryMs: 15 * 60 * 1000, // Scout: DexScreener token-profiles, boosts and search only (no GeckoTerminal)
    marketEveryMs: 60 * 1000,         // Market Data: DexScreener snapshot + 1-min price sample
    markEveryMs: 10 * 1000,           // Exit Monitor tick. Trades at/above +2.5% (or with the profit lock armed) are quoted every tick; others every markSlowEveryMs
    markSlowEveryMs: 15 * 1000,       // default sell-quote gap for trades not yet in the fast band
    fastMarkMinPct: 2.5,              // once current P&L or peak is >= +2.5%, quote every 10 s (flush + pullback; any open trade)
    reviewCheckEveryMs: 60 * 1000,    // how often we check whether the UTC day rolled over
    tunerEveryMs: 60 * 60 * 1000,     // TUNER: review entry knobs once an hour
    maxCandidatesPerScan: 8,          // CHIEF looks at most at 8 candidates per scan (signals are still all counted)
    freshDiscoveryEveryMs: 2 * 60 * 1000 // FRESH scout: DexScreener lists + one GT 5-min page, every 2 min (was 4; GT answers 429 about half the time from Railway, more tries = more pages read; GT cap is 30/min, we make 30/h)
  },

  http: {
    timeoutMs: 10000,     // shared fetch helper timeout
    retries: 1,           // retry once on failure (not on 429)
    retryDelayMs: 1000,
    backoff429Ms: 60000,  // after HTTP 429, pause that host for 60 s
    hostGapMs: {          // minimum gap between calls to the same host
      'api.geckoterminal.com': 6500, // 6.5 s between GT calls (set 30 Nov 20:11 UK); shared by discovery and backfill
      'api.dexscreener.com': 350, // ~171 calls/min, under the 200/min cap (pair/token group is 300/min)
      'api.rugcheck.xyz': 1000,
      'lite-api.jup.ag': 250,
      'api.x.ai': 0,
      'api.mainnet-beta.solana.com': 200
    }
  },

  discovery: {
    // Coin discovery is DexScreener only (token-profiles, token-boosts, search). GeckoTerminal trending and
    // volume pages are not called. GT hourly candles remain in strategies.range.rangeUrl as a non-blocking
    // fallback, and are not fetched while RANGE is paused.
    poolsPages: 0,
    maxWatchlist: 300,
    // DexScreener: pair/token/search group 300/min; profile/boost group 60/min. A few calls per 15-min run
    // plus a 4-min fresh scout stay well under both caps (hostGap 350 ms is a floor, not a target).
    dexscreenerSearchUrl: 'https://api.dexscreener.com/latest/dex/search?q={q}',
    // 6 Dec 2026 (t43u): venue-name searches return the established, liquid pairs of each venue (a live test
    // found 39 extra SOL-quoted coins with >= $100k liquidity and >= 3 days age that the profile/boost lists miss).
    // The watch list was 34 such coins; flush / pullback / range can only trade what is on it.
    dexscreenerSearch: ['SOL', 'raydium', 'meteora', 'orca', 'pumpswap', 'sol meme', 'pump', 'chill'],
    dexscreenerLists: [
      { url: 'https://api.dexscreener.com/token-profiles/latest/v1', source: 'ds-profiles' },
      { url: 'https://api.dexscreener.com/token-profiles/recent-updates/v1', source: 'ds-profiles-recent' },
      { url: 'https://api.dexscreener.com/token-boosts/latest/v1', source: 'ds-boosts' },
      { url: 'https://api.dexscreener.com/token-boosts/top/v1', source: 'ds-boosts-top' }
    ],
    dropAfterMs: 6 * 60 * 60 * 1000, // drop coins not seen for 6 hours
    // Coins still priced with a SOL pair and at least this liquidity have lastSeen refreshed
    // on every market snapshot, so they are not dropped just because they fell off a DexScreener
    // boost/trending list. The watch list shrank 192 -> 133 in ~15 h (1 Dec) under the 6 h rule.
    keepMinLiquidityUsd: 80000, // same floor as the pullback universe
    // SOL, stablecoins and liquid-staking tokens are never watched
    skipMints: [
      SOL_MINT,
      'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
      'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
      'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',  // mSOL
      'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', // JitoSOL
      'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1',  // bSOL
      'jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v',  // JupSOL
      '5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm', // INF
      '7dHbWXmci3dT8UFYWYZweBLXgycu7Y3iL6trKn1Y7ARj', // stSOL
      'he1iusmfkpAdwvxLNGV8Y1iSbj4rUy6yMhEA3fotn9A',  // hSOL
      'Dso1bDeDjCQxTrWHqUUi63oBvV7Mdm6WaobLbQ7gnPQ',  // dSOL
      'vSoLxydx6akxyMD9XEcPvGYNGq6Nn66oqVb3UkGkei7',  // vSOL
      'LSTxxxnJzKDFSLr4dUkPcmCf5VyryEqzPLz5j4bpxFp',  // LST
      'BonK1YhkXEGLZzwtcvRTip3gAL9nCeQD7ppZBLXhtTs', // bonkSOL
      'HUBsveNpjo5pWqNkH57QzxjQASdTVXcSK7bVKTSZtcSX', // hubSOL
      'picobAEvs6w7QEknPce34wAE4gknZA9v5tTonnmHYdX',  // picoSOL
      '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PYUSD
      'USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB'   // USD1
    ],
    // Big, liquid Solana coins kept on the watch list for the RANGE strategy (re-seen at every discovery run,
    // no extra API calls: DexScreener prices them in the normal 30-mint batches). A wrong/unknown mint simply has no SOL pair.
    seedMints: [
      ['DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', 'BONK'], ['EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', 'WIF'],
      ['7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr', 'POPCAT'], ['JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 'JUP'],
      ['6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN', 'TRUMP'], ['2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv', 'PENGU'],
      ['9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump', 'Fartcoin'], ['MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5', 'MEW'],
      ['ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82', 'BOME'], ['4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R', 'RAY'],
      ['jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL', 'JTO'], ['HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3', 'PYTH'],
      ['orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE', 'ORCA'], ['CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump', 'GOAT'],
      ['2qEHjDLDLbuBgRYvsxhc5D6uDWAivNFZGan56P1tpump', 'PNUT'], ['ED5nyyWEzpPPiWimP8vYm7sD7TD3LAt3Q3gRTWHzPJBY', 'MOODENG'],
      ['63LfDmNb3MQ8mw9MtZ2To9bEA2M71kZUUGq5tiJxcqj9', 'GIGA'], ['A8C3xuqscfmyLrte3VmTqrAq8kgMASius9AFNANwpump', 'FWOG']
    ],
    // symbol-based safety net (case-insensitive): stables, wrapped ETH/BTC and xxxSOL staking tokens
    skipSymbolPattern: '^(W?SOL|USDC|USDT|USDS|USDE|PYUSD|USD1|USDG|EURC|FDUSD|DAI|WETH|ETH|WBTC|BTC|CBBTC|ZBTC|TBTC|[A-Za-z]{0,8}SOL)$'
  },

  market: {
    // Chain-scoped form of latest/dex/tokens (up to 30 mints). token-pairs/v1 is used when a pinned pool is missing.
    dexscreenerUrl: 'https://api.dexscreener.com/tokens/v1/solana/{mints}',
    dexscreenerTokenPairsUrl: 'https://api.dexscreener.com/token-pairs/v1/solana/{mint}',
    batchSize: 30,                       // mints per DexScreener call
    historyKeepMs: 3 * 60 * 60 * 1000 + 10 * 60 * 1000, // keep a bit over 3 h
    minSampleGapMs: 50 * 1000            // at most one own sample per ~minute
  },

  // Optional: fill the 3-hour price history for promising coins from GeckoTerminal
  // 1-minute candles (real trades, priced in SOL) so the bot is not blind for 3 h
  // after a coin joins the watch list. Set enabled:false to use ONLY own samples.
  historyBackfill: {
    enabled: false, // GT 1-min candles retired: GT is reserved for hourly 24h-range candles and trending pages. Own 1-min samples still fill history.
    url: 'https://api.geckoterminal.com/api/v2/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&limit=200&currency=token&token={mint}',
    maxPerTick: 1, // at most one GT candle call per market tick
    retryAfterMs: 90 * 60 * 1000, // don't retry a failed/ok backfill for 90 min
    skipWhenBackingOff: true
  },

  entry: {
    // Universe
    minLiquidityUsd: 80000,       // cycle 2: 60k -> 80k (7-day backtest: liq < $80k averaged -1.82% after costs)
    maxLiquidityUsd: 3000000,
    minAgeDays: 3,                // cycle 2: 1 -> 3 (backtest: coins 1-3 days old averaged -1.58%)
    minVolume24hUsd: 150000,
    // Trend (h24 / h6 only — do not require a 2h/3h lookback price)
    minH24Pct: 5,
    maxH24Pct: 40,                // owner 2026-12-02: SYSTEM suggestion adopted – coins up >= 40% in 24 h averaged -34.55% (8 trades) vs -1.48% (10)
    minH6Pct: 0,
    requireAbovePrice3hAgo: false,
    trendLookbackMin: 120,
    lookbackToleranceMin: 15,
    // Pullback
    pullbackMinPct: 4,
    pullbackMaxPct: 16,
    highWindowMin: 120,
    minHistoryForHighMin: 45,  // need at least this much history inside the 2-h window
    h1MinPct: -10,
    h1MaxPct: -1.5,
    // Bounce
    minM5Pct: 0.3,
    minBuySellRatio5m: 1.15,
    minVolume5mUsd: 400,
    minAboveLow15mPct: 0.8,
    lowWindowMin: 15,
    // Hygiene
    retradeCooldownHours: 6,
    stopLossCooldownDays: 3,
    // After a -100% / no-route rug exit: that mint is banned for good, and the same ticker
    // is banned for rugBanSymbolDays (QI on 3 Dec: FbsQM3… dumped to a 0 SOL sell quote in 3 min,
    // then a new mint with the same "QI" ticker and the same metadata URI was bought 1 h 45 min later).
    rugBanMinLossPct: -90,
    rugBanSymbolDays: 30,
    // Second entry type: momentum continuation (buy strength near the highs of an uptrend)
    momentum: {
      enabled: false,            // RETIRED for the 4-strategy test (too close to the live Phantom bot); code kept
      maxPullbackPct: 4,         // still within 4% of the 2-h high (not a pullback)
      minHistoryMin: 45,
      highWindowMin: 120,
      h1MinPct: 1.5,
      h1MaxPct: 10,              // reject vertical hour-pumps
      minM5Pct: 0.4,
      minBuySellRatio5m: 1.15,
      minVolume5mUsd: 1000,      // stricter than pullback: buying highs needs more size
      minAboveLow15mPct: 0.5
    }
  },

  safety: {
    rugcheckUrl: 'https://api.rugcheck.xyz/v1/tokens/{mint}/report',
    requireMintRevoked: true,
    requireFreezeRevoked: true,
    rejectRugged: true,
    maxTop10HolderPct: 35,         // applied to the top-10 share WITHOUT pool/AMM/exchange accounts
    topHoldersCount: 10,
    holderListLength: 20,          // holders kept from the report so pools can be skipped and the next ones counted
    // RugCheck knownAccounts types (substring, case-insensitive) that are NOT real holders
    excludeKnownTypes: ['AMM', 'POOL', 'LIQUIDITY', 'EXCHANGE', 'CEX', 'DEX'],
    cacheMinutes: 30,
    rpcUrl: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com'
  },

  cost: {
    quoteUrl: 'https://lite-api.jup.ag/swap/v1/quote?inputMint={in}&outputMint={out}&amount={amount}&slippageBps={slippage}',
    slippageBps: 150,
    maxRoundTripPct: 0.8,                 // skip if quote round trip loses more than this
    includeNetworkFeesInRoundTrip: false, // false = gate on Jupiter quotes only (fees still charged on every trade)
    reQuoteDelayMs: 5000,                 // after the Chief approves, wait this long, then fetch a 2nd buy quote for the entry
    maxReQuoteTokenLossPct: 1             // cancel the buy if the 2nd quote gives more than 1% fewer tokens
  },

  exits: {
    takeProfitPct: 4,
    stopLossPct: -3.5,
    lockArmPct: 2.5,        // once +2.5% was reached...
    lockFloorPct: 0.5,      // ...never close below +0.5%
    bounceCheckMin: 30,     // after 30 min...
    bounceMinPct: 0.5,      // ...sell if P&L is below +0.5%
    maxHoldMin: 60,         // hard limit
    maxQuoteFailures: 6,    // close at last good quote after 6 failed sell quotes in a row...
    noRouteBooksZero: true  // ...but if Jupiter says "No routes found" (liquidity gone), the rest is booked at 0 SOL (test strategies)
  },

  // Universal pre-buy rug shield + in-trade liquidity shock exit. Applies to EVERY strategy, on top of
  // that strategy's own entry rules. 6 Dec 2026 (t33u): 97% of the 7-day test loss was five rugs /
  // dead-quote exits (QI#1, ACR, NVIDIA, 黑马币, RUNNER). Normal trades were about flat after costs.
  // QUOTE GUARD (7 Dec 2026, t45u). Before any paper exit (stop, trail, time, LIQ_SHOCK) the Jupiter sell quote is compared with the
  // value the DexScreener pair price implies for the tokens held. If the quote is > maxBelowDsPct below it, it is SUSPECT: no exit
  // on it, re-quote every mark tick (10 s). Exit on it only if it is still suspect after holdMs AND DexScreener liquidity or price
  // fell >= confirmDropPct since the guard started (or LIQ_SHOCK fires) = a real rug. If DexScreener catches up (gap back under
  // maxBelowDsPct) the quote is no longer suspect and the normal exits run. After maxGuardMs without confirmation the quote is
  // used, but an exit on a still-suspect quote never sets a mint/ticker rug ban. Mirrors the live Chief's guard (ACR -92% quote).
  quoteGuard: { enabled: true, maxBelowDsPct: 30, holdMs: 60 * 1000, retryEveryMs: 10 * 1000, confirmDropPct: 30, maxGuardMs: 10 * 60 * 1000, keep: 50 },

  shield: {
    maxSingleNonPoolHolderPct: 20,  // veto if any one non-pool holder has more than this; QI investigation 99.9%
    maxLiqDropPct: 25,              // veto if liquidity fell this much over ~15 min or 1 h (needs our own samples)
    liqDropLookbacksMs: [15 * 60 * 1000, 60 * 60 * 1000],
    liqKeepMs: 90 * 60 * 1000,
    liqSampleGapMs: 50 * 1000,
    maxCollapsePct: 30,             // veto if h1 or h6 is <= -30 (ACR was h1 -69.9%, h6 -63.1%)
    minLiquidityUsd: 80000,         // early FRESH rugs were $36k–$56k; the FRESH winners were $96k and $141k
    minAgeDays: 3,                  // for pools >= 1 day old (flush ACR was 2.42 d)
    minPoolAgeMin: 15,              // for young pools; NVIDIA 14 min, 黑马币 8.8, RUNNER 10.7; Warren was 15.5
    maxPriceImpactPct: 8,           // Jupiter buy or sell quote, right before the paper buy
    minSellRecoverPct: 90,          // sell quote must return at least this % of the buy (strategy cost caps are tighter)
    emergencyLiqDropPct: 40         // exit an open trade if DexScreener liquidity vs entry has fallen this much
  },

  risk: {
    maxOpenTrades: 3,
    maxSolInTrades: 0.15,       // 6 Dec 2026: 3 trades of 0.05 SOL (was 0.75 when size was 0.25)
    dailyLossLimitSol: -0.15,   // about three full losses at 0.05 SOL (was -0.5 with the bigger size)
    maxConsecutiveLosses: 3,
    lossStreakPauseHours: 3,
    reviewBalanceSol: 1.0       // below this paper balance: stop buying, REVIEW NEEDED
  },

  ai: {
    // At most ONE agent uses AI: the CHIEF, and only to BLOCK a buy.
    enabled: Boolean(process.env.XAI_API_KEY),
    agent: 'CHIEF',
    url: 'https://api.x.ai/v1/chat/completions',
    model: process.env.XAI_MODEL || 'grok-4-fast-non-reasoning',
    dailyCallCap: 100,
    timeoutMs: 15000
  },


  tuner: {
    enabled: true,
    noBuyHours: 3,              // loosen one step if no paper buy in this many hours
    tightenAfterTrades: 10,     // look at this many most recent closed trades
    tightenIfAvgPctBelow: 0,    // tighten one step if their average after-cost % is below this
    tightenMinTrades: 3,        // ...as soon as a strategy has 3 closed test trades (was: wait for 10)
    noLoosenIfLosing: true,
    // 6 Dec 2026 (t43u, evening): the TUNER may never TIGHTEN. On 6 Dec it had pushed flush to $130k liquidity / 15% drops on the
    // old (rug-heavy) trades and then sat at its loosest values with 0 trades in 10 h. Every knob's `max` is now the written
    // rule, so the worst the TUNER can do is hold; it can only loosen toward each knob's `min` after 3 h without a buy.
    neverTighten: true,
    // 'testStart' means the TUNER only tightens on trades opened in the current test window (s.test.startedAt).
    // Older trades stay in history and still block loosening via noLoosenIfLosing.
    judgeSince: { fresh: 'testStart', flush: 'testStart' },
        // never loosen a strategy whose closed test trades average below 0% after costs (>= 2 trades), or while it is paused
    // Each hour, every listed knob moves one step. loosen:'down' means smaller is looser.
    // min = loosest allowed for 'down' knobs, tightest allowed for 'up' knobs (momentum h1 max).
    // max = tightest allowed for 'down' knobs, loosest allowed for 'up' knobs.
    // The TUNER never touches cost cap, risk, safety, trade size or paper mode.
    knobs: [
      // cycle 2: floors raised to the base rules (7-day backtest: loosened rules -0.68%/trade, base rules +0.32%)
      // owner 2026-12-02 ('more aggressive'): pullback knobs pinned at the base rules (max = min), so the TUNER can no longer tighten them
      { path: 'minLiquidityUsd',    step: 10000, min: 80000,  max: 80000,  loosen: 'down', integer: true },
      { path: 'minVolume24hUsd',    step: 25000, min: 150000, max: 150000, loosen: 'down', integer: true },
      { path: 'pullbackMinPct',     step: 0.5,   min: 4,      max: 4,      loosen: 'down' },
      { path: 'minM5Pct',           step: 0.05,  min: 0.3,    max: 0.3,    loosen: 'down' },
      { path: 'minBuySellRatio5m',  step: 0.05,  min: 1.15,   max: 1.15,   loosen: 'down' },
      { path: 'minVolume5mUsd',     step: 100,   min: 400,    max: 400,    loosen: 'down', integer: true }
    ],
    // Each test strategy has its OWN knobs, steps, floors and ceilings (paths are inside CONFIG.strategies.<name>).
    // The pullback strategy uses `knobs` above (paths inside CONFIG.entry). Never: risk, safety, cost caps, size, mode.
    strategyKnobs: {
      flush: [
        // cycle 2: floors pinned at the written rules (no loosening below them)
        { path: 'minDropPct',          step: 1,     min: 12,     max: 12,      loosen: 'down' },
        { path: 'heavyVolumeMultiple', step: 0.25,  min: 2,      max: 2,       loosen: 'down' },
        { path: 'minBuySellRatio5m',   step: 0.05,  min: 1.2,    max: 1.2,     loosen: 'down' },
        { path: 'minAboveLowPct',      step: 0.25,  min: 1,      max: 1,       loosen: 'down' },
        { path: 'minLiquidityUsd',     step: 10000, min: 80000,  max: 80000,   loosen: 'down', integer: true }
      ],
      range: [
        // cycle 2: can't loosen past the official rules (28-day backtest: range -0.37%/trade, loosened slightly worse)
        { path: 'bottomZonePct',       step: 2.5,   min: 15,     max: 20,      loosen: 'up' },
        { path: 'minRangeWidthPct',    step: 0.5,   min: 3,      max: 5,       loosen: 'down' },
        { path: 'minLiquidityUsd',     step: 100000, min: 1000000, max: 1500000, loosen: 'down', integer: true }
      ],
      fresh: [
        // 6 Dec 2026: floors raised to the live tightened values, then min liquidity to $80k (see shield).
        { path: 'minLiquidityUsd',     step: 5000,  min: 50000,  max: 50000,   loosen: 'down', integer: true },
        { path: 'minTxns',             step: 25,    min: 225,    max: 225,     loosen: 'down', integer: true },
        { path: 'minBuySellRatio',     step: 0.05,  min: 1.5,    max: 1.5,     loosen: 'down' }
      ]
    }
  },

  // ---------- Strategy test window on ONE shared 2.0 SOL paper wallet ----------
  // 6 Dec 2026 (t33u): new window after the rug-shield overhaul. Earlier trades stay in history
  // (tagged legacy when this id first starts) and are left out of the comparison.
  // Shared (whole desk): max 3 open, max 0.15 SOL in trades, -0.15 SOL daily stop, REVIEW NEEDED below 1.0 SOL.
  // Per strategy: its own trade size, cost cap, exits, TUNER knobs, signal counts and 3-loss / 3-h cooldown.
  // One-shot manual unlocks of ONE strategy's loss-streak pause, asked for by the user.
  // Applied once at startup (recorded in state.manualUnlocks, never re-applied) and only before validUntil.
  // Resets only that strategy's cooldown and loss streak; shared limits, other strategies and the LP check are untouched.
  // One-shot TUNER resets: put ONE strategy's TUNER knobs back on their floors (= the written rules) and clear its saved
  // overrides. Applied once at startup (recorded in state.tunerResets, never re-applied). Never touches risk, safety,
  // cost caps, size or mode. flush: the TUNER had tightened every knob to its ceiling on 2 trades taken under the
  // pre-cycle-2 rules (the only trade under the current rules won +4.58%).
  tunerResets: [
    { id: 'flush-cycle2-2026-11-30', strategy: 'flush', note: 'tightened on pre-cycle-2 trades; reset to the written rules' }
  ],
  manualUnlocks: [
    { id: 't16u-fresh-2026-11-29', strategy: 'fresh', validUntil: '2026-11-29T17:10:57Z', note: 'manual unlock by Liviu (t16u: "unlock it")' }
  ],
  // Gate memory: a coin / pool that failed a gate for a reason that does not change minute to minute is not sent
  // to the CHIEF again for a while, so it stops taking candidate slots (max 8 per scan) from coins that can pass.
  // Signals are still counted. The rules themselves are unchanged.
  gateMemory: {
    enabled: true,
    structuralSafetyMin: 360,   // established coins (pullback / flush / range): top-10 > limit, mint / freeze authority not revoked
    lpNotLockedMin: 30          // fresh pools whose LP is verifiably NOT locked/burned (re-checked after 30 min)
  },
  test: {
    id: 'exits-2026-12-07',       // 7 Dec 2026 (t45u): new window because exits changed (quote guard, breakout/fresh exits, flush off)
    days: 7,                      // flagged complete after 7 days; the desk does NOT stop by itself
    strategies: ['fresh', 'breakout']
  },

  strategies: {
    pullback: {                   // rules live in CONFIG.entry; exits in CONFIG.exits
      // Paused 5 Dec 2026 (Lucy): 11 test trades, -0.64% avg after costs, -0.0163 SOL; 6 of 11 lost and 4 of those
      // were BOUNCE_FAILED (barely bounced at 30 min). At 0.25 SOL: 4 trades, 3 losses in a row, -0.0154 SOL.
      // Open trades still exit under the usual rules. Set enabled:true to turn it back on. Code is kept.
      enabled: false, sizeSol: 0.05, maxRoundTripPct: 0.8, maxConsecutiveLosses: 3, lossStreakPauseHours: 3 // 6 Dec 2026: 0.25 -> 0.05 SOL (paused; negative expectancy, not re-enabled)
    },
    flush: {
      // 7 Dec 2026 (t45u): DISABLED. 0 buys in 20+ h of the flow window with every TUNER knob at its floor; its 11 earlier
      // test trades were -12% to -19% losers and ACR (-100%, a real pool dump) was a flush buy. Code kept; the TUNER skips
      // disabled strategies. Open flush trades (none now) would still exit under their own rules.
      enabled: false, sizeSol: 0.05, maxRoundTripPct: 0.8, maxConsecutiveLosses: 3, lossStreakPauseHours: 3, // 6 Dec 2026: 0.25 -> 0.05 SOL (~2.5–3% of the 2 SOL start; one rug no longer wipes the week)
      minAgeDays: 3,              // 6 Dec 2026: 2 -> 3 (ACR was 2.42 d and went to -100%)
      minLiquidityUsd: 80000,     // 6 Dec 2026 (t43u, evening): 100k -> 80k = the shield / pullback floor (the TUNER had pinned 100k as its loosest value)
      minDropPct: 12,             // high -> later low inside the last 60 min (own 1-min samples), or DexScreener h1 <= -12%
      maxDropPct: 30,             // 6 Dec 2026 (Lucy): skip drops > 30% in 60 min. All 11 earlier flush buys were -12% to -19%;
                                  // ACR (-70.9% in 60 min, 2.4-day-old pool) went to -100% 9 min after the buy (-0.2502 SOL).
      dropWindowMin: 60,
      minHistoryMin: 30,          // need >= 30 min of samples in the window to measure the drop from history
      // "Heavy volume": the last hour traded at least 2x the average hourly volume of the last 24 h
      // (DexScreener volume.h1 >= 2 * volume.h24 / 24).
      heavyVolumeMultiple: 2,
      minBuySellRatio5m: 1.2,     // last 5 min: buys / sells (DexScreener txns.m5)
      minAboveLowPct: 1,          // price at least 1% above the low of the drop
      maxAboveLowPct: 3,          // cycle 2: 6 -> 3 – not more than 3% above it (otherwise the rebound already happened)
      requireM5Up: true,          // cycle 2: the last 5-min price change (DexScreener m5) must be > 0
      takeProfitPct: 5, stopLossPct: -4,
      lockArmPct: 2.5, lockFloorPct: 1.0, // profit lock on quoted after-cost P&L – once +2.5% was reached, sell at <= +1%.
                                          // 4 Dec 2026: floor 0.5 -> 1.5 after BRUH / mihao closed red (next 15-s quote had already
                                          // fallen through +0.5%). Same day, Liviu (t31u): floor 1.5 -> 1.0, and quote every 10 s once
                                          // a trade is >= +2.5% or the lock is armed, so a fast giveback is caught nearer the floor.
      notUpCheckMin: 30,          // at 30 min: sell if after-cost P&L <= 0
      maxHoldMin: 60              // hard cap if it was up at 30 min but never reached +5%
    },
    breakout: {
      // NEW 6 Dec 2026 (t43u, evening). Volume-spike breakout on established coins, held with a trailing stop (not a fixed target).
      // Why: pullback and flush (buy dips, take small fixed profits) lose ~0.4–1% per trade after the 0.8% round-trip cost
      // (0.4% of it is the 2 x 0.0001 SOL paper network fee at 0.05 SOL) in the live window AND in a 10-day, 31-coin candle
      // backtest (35 coins). Same data, buying breakouts above the 2-h high on a 5-min volume spike, trailing exit, h24 >= 0:
      // >= 3x -> -0.15%/trade, >= 4x -> -0.01%, >= 5x -> +0.38% (160 trades, 4/day), >= 6x -> +0.72% (132 trades, 3.3/day),
      // >= 8x -> +0.98% (102 trades). Win rate 36-42%, median -1.4%, both halves positive from 5x up. CAUTION: the profit is
      // a right tail: without the best 3 coins (CLAUDIA +103% trade, XFEE, swarms) every threshold is -0.45% to -0.8%; and the
      // coins were picked by TODAY's liquidity (survivor bias). So this is an experiment at the normal 0.05 SOL size,
      // judged only on the new window, not a proven edge. 5x chosen over 6x for ~20% more trades at nearly the same result.
      // Paused 10 Dec 2026: window exits-2026-12-07 kill rule met (22 trades, avg -0.34% after costs, 5 wins / 17 losses, 19 NO_PROGRESS exits; rule: >= 20 trades avg below -0.3%).
      // Open trades still exit under the usual rules. Set enabled:true to turn it back on. Code is kept.
      enabled: false, sizeSol: 0.05, maxRoundTripPct: 0.8, maxConsecutiveLosses: 5, lossStreakPauseHours: 2, // win rate ~39%: 3 losses in a row is normal, so the pause needs 5
      minLiquidityUsd: 250000, maxLiquidityUsd: null, minAgeDays: 5,
      minH24Pct: 0, maxH24Pct: 60,    // 24 h trend not negative; not already a vertical pump
      highWindowMin: 120, minHistoryMin: 45, breakMarginPct: 0.3, // price >= 0.3% above the highest own sample of the last 2 h (excluding the last 5 min)
      volMultiple: 5,                 // last-5-min volume >= 5x the 24 h average 5-min volume (DexScreener volume.m5 vs volume.h24 / 288)
      stopLossPct: -3,
      lockArmPct: 3, trailPoints: 2.5, // once +3% was reached, sell if P&L falls 2.5 points below its peak (also switches to 10 s quotes)
      // 7 Dec 2026 (t45u): first 4 breakout trades all lost (-1.73% avg): FARTBOY -1.38%, Fartcoin -1.56%, CATE -0.58% sat 180 min
      // for nothing (peaks -0.23%, +0.74%, +0.01%), CLAUDIA hit the -3% stop in 1 min (peak -0.51%). So:
      // - NO_PROGRESS: exit after 25 min if the peak never reached +1.5% (all three time-limit losers would have left at 25 min)
      // - max hold 180 -> 90 min
      // - entry confirmation: the next completed 5-min candle after the break candle must close above the breakout level
      //   (prior high + breakMarginPct); CLAUDIA-style instant reversals no longer get bought on the spike itself.
      noProgressMin: 25, noProgressPeakPct: 1.5,
      maxHoldMin: 90,
      confirmCandleMin: 5
    },
    range: {
      // Paused 30 Nov 2026 (outside data: buy-the-bottom-20% lost after costs on 7 months of big-meme prices).
      // Open trades still exit under the usual rules. Set enabled:true to turn it back on. Code is kept.
      enabled: false, sizeSol: 0.05, maxRoundTripPct: 0.5, maxConsecutiveLosses: 3, lossStreakPauseHours: 3, // 6 Dec 2026: 0.1 -> 0.05; stays paused (sample too small, no proven edge)
      minLiquidityUsd: 1000000,
      bottomZonePct: 20,          // price in the bottom 20% of the 24h high-low range
      minRangeWidthPct: 3,        // (high-low)/low >= 3%, so the middle of the range is worth more than the costs
      // 24h high/low: own 1-min samples (hourly buckets) + current price. DexScreener has no OHLCV candles.
      // GeckoTerminal hourly candles are a non-blocking fallback only (skipped while RANGE is paused, and
      // skipped when GT is backing off). Discovery no longer calls GT.
      rangeUrl: 'https://api.geckoterminal.com/api/v2/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=24&currency=token&token={mint}',
      rangeRefreshMin: 45,
      rangeFetchPerTick: 1,
      gtRangeMaxAgeMin: 360,      // a GT range older than 6 h is not used (own buckets cover the gap meanwhile)
      ownRangeMinHours: 20,       // own hourly buckets alone are used once they cover >= 20 h (GT 429s on Railway)
      ownRangeMinLiquidityUsd: 500000, // keep own hourly buckets for coins at least this liquid
      // "5-min candle turns up": built from the desk's own 1-min samples. Latest candle = samples in the last
      // 5 min (+ current price), previous candle = the 5 min before. Turns up = close > open AND close > previous
      // close AND DexScreener m5 > 0.
      candleMin: 5,
      takeProfitPct: 3, stopLossPct: -2.5, maxHoldMin: 180   // + exit when price reaches the range middle
    },
    fresh: {
      // Re-enabled 6 Dec 2026 (t33u) behind the universal rug shield, at 0.05 SOL (~2.5–3% of the wallet).
      // The only large winners in the first test window were FRESH runners (Warren +77.83% trail,
      // QI#2 +21.16%). The first-window FRESH loss was almost all rugs on thin, very new pools.
      // New floors: $80k liquidity (was $50k live / $30k written), 15 min pool age (was 5),
      // minTxns 225 and buy/sell 1.5 (the live tightened values; not loosened). Trailing at the
      // 45-min cap and the rug-ban after a -100%/no-route exit stay on.
      // 6 Dec 2026 (t43u) – 0 FRESH signals in 10 h. Cause was DISCOVERY, not the floors: the DexScreener profile/boost
      // lists held 0 pools under 6 h old with >= $30k liquidity in a live test, while one GeckoTerminal 5-min trending
      // snapshot (4 calls) held 7 pools aged 15–30 min with >= $30k. (Fresh audit rows per day: 29–69 on 1–3 Dec with
      // GT, 1 per day after the 4 Dec DexScreener-only scout.) So: one GT 5-min trending page per scout run is back
      // (non-blocking, 429-safe); the scout no longer skips mints the main watch list already holds; every mint-only
      // profile row is resolved (was the first 30); pool age window 15–30 -> 15–60 min.
      // Liquidity: first-window FRESH trades under $80k lost 7 of 7 (4 of them after the 15-min age rule; avg -10.8%).
      // So the $80k rule stays for the full size. $50k–$80k pools are allowed only at 0.02 SOL (sizeTiers), where even a
      // rug costs 0.02 SOL (1% of the wallet) – this is a data-gathering tier, judged by the TUNER-free test window.
      enabled: true, sizeSol: 0.05, maxRoundTripPct: 2.5, includeNetworkFeesInRoundTrip: true, maxConsecutiveLosses: 3, lossStreakPauseHours: 3, // 2.5% all-in (quote + two 0.0001 SOL fees)
      minPoolAgeMin: 15, maxPoolAgeMin: 60,
      minLiquidityUsd: 50000,
      // liquidity below `ltLiquidityUsd` uses that tier's size (the shield's own liquidity floor is overridden to the same $50k)
      sizeTiers: [{ ltLiquidityUsd: 80000, sizeSol: 0.02 }],
      otherPoolSizeSol: 0.02,      // non-"pump" mints (verified PumpSwap pool, LP burned) trade at this size
      shieldMinLiquidityUsd: 50000,
      minTxns: 225,               // buys + sells since the pool was created (DexScreener txns.h1; pool < 1 h old)
      minBuySellRatio: 1.5,       // buys / sells since creation
      // DexScreener lists + a short search, every 4 min. Same watch filters as before (age <= maxPoolAgeMin,
      // reserve >= minReserveToWatchUsd, pump.fun graduate + canonical pool). Buy rules are unchanged.
      // Scout still runs while FRESH is paused so /api/fresh-audit would-veto lines keep being logged.
      freshDsLists: [
        { url: 'https://api.dexscreener.com/token-profiles/latest/v1', source: 'ds-profiles' },
        { url: 'https://api.dexscreener.com/token-profiles/recent-updates/v1', source: 'ds-profiles-recent' },
        { url: 'https://api.dexscreener.com/token-boosts/latest/v1', source: 'ds-boosts' },
        { url: 'https://api.dexscreener.com/token-boosts/top/v1', source: 'ds-boosts-top' }
      ],
      freshSearch: ['pump'],
      // One GeckoTerminal 5-min trending page per scout run (every 2 min; pages rotate 1..4 => each page every 8 min,
      // 30 calls/h vs a 30/min cap). Non-blocking: a 429 or error only skips that page (host backs off 60 s).
      freshGtEnabled: true,
      freshGtUrls: [
        'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=1&duration=5m',
        'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=2&duration=5m',
        'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=3&duration=5m',
        'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=4&duration=5m'
      ],
      maxProfileResolves: 150,     // mint-only profile/boost rows resolved per run, in tokens/v1 batches of 30 (was: first 30 only)
      // Cycle 2: FRESH trades only the canonical PumpSwap pool of a pump.fun graduate (mint ends in "pump").
      // Pool = PDA(["pool", u16 0, creator, mint, WSOL], PumpSwap) with creator = PDA(["pool-authority", mint], pump.fun).
      // At discovery it is checked on-chain: owned by PumpSwap, base = the mint, quote = WSOL, lp_supply >= minPoolLpSupplyRaw
      // and >= the LP check's minimum burned. Market data, the LP check and the buy quotes (Jupiter, PumpSwap only, route must
      // be that exact pool) are pinned to it. Meteora and hand-made side pools are skipped. Sells use Jupiter's best route.
      canonicalPool: {
        enabled: true,
        mintSuffix: 'pump',
        // 6 Dec 2026 (t43u): 15 of the 26 young PumpSwap pools in one GT 5-min trending snapshot had a mint that does not end in
        // "pump" (MONA, QRL, GAYTES, ACR ...), so the canonical-pool rule alone dropped most of the feed. Such a pool is now accepted
        // if the discovery row says it is a PumpSwap pool AND the pool account is verified on-chain (owner PumpSwap, base = mint,
        // quote = WSOL, >= 90% LP burned); it is pinned like a canonical pool and traded at otherPoolSizeSol. All other FRESH
        // checks (RugCheck, holders, shield, sell route) are unchanged.
        allowOtherPumpSwapPools: true,
        pumpProgram: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
        jupiterDexes: 'Pump.fun Amm',
        dexscreenerPairsUrl: 'https://api.dexscreener.com/latest/dex/pairs/solana/{pairs}',
        maxResolvesPerRun: 12,     // each = 2 public-RPC calls (pool account + LP mint supply)
        failCacheMin: 20           // a mint that is not a verified graduate is not re-checked for 20 min
      },
      minReserveToWatchUsd: 15000, // DexScreener liquidity.usd needed to put a new pool on the fresh watch list
      auditWhilePausedMin: 15,     // while paused, re-log a coin's would-veto / fake-volume audit at most this often
      maxFreshWatch: 60,
      // Safety is the desk's strict rule: mint AND freeze authority revoked, top-10 holders <= 35%
      // (RugCheck, then Solana RPC fallback). If safety cannot be verified: skip.
      // LP lock / burn gate (strict): buy only if >= 90% of the pool's LP is verifiably locked or burned.
      //  1) RugCheck report: markets[pubkey == our pool].lp.lpLockedPct (covers pump AMM, Raydium, Meteora DAMM, ...)
      //  2) else on-chain (Solana RPC) by the pool account's program:
      //     - PumpSwap (pAMMBay6...): pool.lp_supply vs the LP mint's current supply -> burned share
      //       (pump.fun graduations burn 100% of LP; pools made by hand keep it withdrawable)
      //     - bonding curves (pump.fun, Meteora DBC, Raydium LaunchLab): nobody can withdraw -> locked by design
      //     - anything else (Meteora DLMM / DAMM, Raydium AMM v4 / CPMM, Orca, ...): unverified -> no buy
      // Log RugCheck insider/risk/creator/mutable/serial fields for every fresh candidate.
      // Enforce on (1 Dec 2026, turned on early): 0-for-6 fresh after costs, and PEGE (the only
      // fresh candidate that reached RugCheck on 1 Dec) had a serial creator (13 launches in 7 d)
      // and was also over the cost cap. Fake-volume stays log-only (unique-buyer data is often missing).
      // Size stays 0.025 SOL until these checks have live evidence they are sound.
      rugcheckVetoes: {
        enforce: true,
        enforceAfter: '2026-12-01T21:30:00Z', // kept for the record; enforce=true means the vetoes are already on
        maxCreatorHoldPct: 5,
        auditKeep: 200,
        fakeVolumeTxnsPerBuyer: 20, // log-only hint if unique-buyer data exists
        serialCreatorMinLaunches: 5,
        serialCreatorDays: 7
      },
      lpCheck: {
        enabled: true,
        minLockedOrBurnedPct: 90,
        minPoolLpSupplyRaw: 1000000, // a PumpSwap pool with fewer LP units than this is (nearly) empty
        pumpSwapProgram: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
        lockedByDesignPrograms: {
          '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P': 'pump.fun bonding curve',
          'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN': 'Meteora DBC bonding curve',
          'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj': 'Raydium LaunchLab bonding curve'
        },
        cacheSeconds: 60
      },
      partialAtPct: 15,           // sell half at +15% after costs
      partialFraction: 0.5,
      trailPoints: 10,            // the other half: exit when its own % drops 10 points below its peak
      // 5 of 6 fresh trades peaked +7% to +25% after costs, then collapsed (stops at -12% or quotes gone).
      // Once +5% was reached, sell at <= +1% rather than waiting for the +15% partial or the -10% stop.
      lockArmPct: 5, lockFloorPct: 1,
      stopLossPct: -10, maxHoldMin: 45, // if still in profit at 45 min, trail off the peak instead of a hard TIME_LIMIT (QI #2 was +21% at the cap, at its peak)
      // 7 Dec 2026 (t45u) runner exits. Fresh winners so far: Warren +77.83% (rest peaked +116%, sold +84%), QI#2 +21.16% (cut by the
      // 45-min clock AT its peak), UBF re-buy +23.5% -> partial at +15%, rest still running. Losers were rugs/stops, not slow fades.
      // - after the partial the rest has NO time cap; it trails trailPoints (10) below its own peak, and runnerTrailPoints (18) once
      //   that peak is >= runnerArmLegPct (+30% on the rest), so a runner can breathe through normal 10-15 pt pullbacks
      // - NO_PROGRESS replaces the hard cap for flat trades: peak < +3% after 30 min -> exit (UBF #1: -1.0% at the 45-min cap,
      //   peak -1.0%, would have left 15 min earlier). The 45-min point now only switches profitable trades to a trail.
      noTimeCapAfterPartial: true, runnerArmLegPct: 30, runnerTrailPoints: 18,
      noProgressMin: 30, noProgressPeakPct: 3,
      // 2 Dec 2026: cancel a fresh buy if the 2nd quote (5 s later) gives > 5% MORE tokens (price falling fast).
      // HEYCLAUDIA +30.5% -> -10.02% and INF +5.2% -> -12.72%; the fresh winner Warren was -0.03%.
      maxReQuoteTokenGainPct: 5
    }
  },

  review: {
    minBucketTrades: 5 // Performance agent needs this many trades per group before suggesting
  },

  team: {
    chatKeep: 500,
    chatShow: 50
  }
};

// Alias used by the improvement plan: CONFIG.fresh.rugcheckVetoes === CONFIG.strategies.fresh.rugcheckVetoes
CONFIG.fresh = CONFIG.strategies.fresh;

module.exports = { CONFIG, SOL_MINT };

