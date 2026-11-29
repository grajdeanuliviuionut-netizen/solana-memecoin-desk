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
    discoveryEveryMs: 15 * 60 * 1000, // Scout: GeckoTerminal discovery (15 min, to stay under GT's rate limit)
    marketEveryMs: 60 * 1000,         // Market Data: DexScreener snapshot + 1-min price sample
    markEveryMs: 15 * 1000,           // Exit Monitor: fresh Jupiter sell quote per open trade
    reviewCheckEveryMs: 60 * 1000,    // how often we check whether the UTC day rolled over
    tunerEveryMs: 60 * 60 * 1000      // TUNER: review entry knobs once an hour
  },

  http: {
    timeoutMs: 10000,     // shared fetch helper timeout
    retries: 1,           // retry once on failure (not on 429)
    retryDelayMs: 1000,
    backoff429Ms: 60000,  // after HTTP 429, pause that host for 60 s
    hostGapMs: {          // minimum gap between calls to the same host
      'api.geckoterminal.com': 4000, // 4 s between GT calls; shared by discovery and backfill
      'api.dexscreener.com': 250,
      'api.rugcheck.xyz': 1000,
      'lite-api.jup.ag': 250,
      'api.x.ai': 0,
      'api.mainnet-beta.solana.com': 200
    }
  },

  discovery: {
    trendingUrl: 'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=1&duration=24h',
    poolsUrl: 'https://api.geckoterminal.com/api/v2/networks/solana/pools?page={page}&sort=h24_volume_usd_desc',
    poolsPages: 3, // trending + 3 volume pages (was 5; 6 GT calls/cycle was tripping 429s)
    maxWatchlist: 200,
    dropAfterMs: 6 * 60 * 60 * 1000, // drop coins not seen for 6 hours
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
    // symbol-based safety net (case-insensitive): stables, wrapped ETH/BTC and xxxSOL staking tokens
    skipSymbolPattern: '^(W?SOL|USDC|USDT|USDS|USDE|PYUSD|USD1|USDG|EURC|FDUSD|DAI|WETH|ETH|WBTC|BTC|CBBTC|ZBTC|TBTC|[A-Za-z]{0,8}SOL)$'
  },

  market: {
    dexscreenerUrl: 'https://api.dexscreener.com/tokens/v1/solana/{mints}',
    batchSize: 30,                       // mints per DexScreener call
    historyKeepMs: 3 * 60 * 60 * 1000 + 10 * 60 * 1000, // keep a bit over 3 h
    minSampleGapMs: 50 * 1000            // at most one own sample per ~minute
  },

  // Optional: fill the 3-hour price history for promising coins from GeckoTerminal
  // 1-minute candles (real trades, priced in SOL) so the bot is not blind for 3 h
  // after a coin joins the watch list. Set enabled:false to use ONLY own samples.
  historyBackfill: {
    enabled: true,
    url: 'https://api.geckoterminal.com/api/v2/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&limit=200&currency=token&token={mint}',
    maxPerTick: 1, // at most one GT candle call per market tick
    retryAfterMs: 90 * 60 * 1000, // don't retry a failed/ok backfill for 90 min
    skipWhenBackingOff: true
  },

  entry: {
    // Universe
    minLiquidityUsd: 60000,
    maxLiquidityUsd: 3000000,
    minAgeDays: 1,
    minVolume24hUsd: 150000,
    // Trend (h24 / h6 only — do not require a 2h/3h lookback price)
    minH24Pct: 5,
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
    // Second entry type: momentum continuation (buy strength near the highs of an uptrend)
    momentum: {
      enabled: true,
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
    maxQuoteFailures: 6     // close at last good quote after 6 failed sell quotes in a row
  },

  risk: {
    maxOpenTrades: 3,
    maxSolInTrades: 0.3,
    dailyLossLimitSol: -0.2,    // stop buying for the rest of the UTC day at this closed P&L
    maxConsecutiveLosses: 3,
    lossStreakPauseHours: 3,
    reviewBalanceSol: 1.5       // below this paper balance: stop buying, REVIEW NEEDED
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
    // Each hour, every listed knob moves one step. loosen:'down' means smaller is looser.
    // min = loosest allowed for 'down' knobs, tightest allowed for 'up' knobs (momentum h1 max).
    // max = tightest allowed for 'down' knobs, loosest allowed for 'up' knobs.
    // The TUNER never touches cost cap, risk, safety, trade size or paper mode.
    knobs: [
      { path: 'minLiquidityUsd',    step: 10000, min: 40000,  max: 150000, loosen: 'down', integer: true },
      { path: 'minVolume24hUsd',    step: 25000, min: 75000,  max: 500000, loosen: 'down', integer: true },
      { path: 'pullbackMinPct',     step: 0.5,   min: 3,      max: 8,      loosen: 'down' },
      { path: 'minM5Pct',           step: 0.05,  min: 0.15,   max: 0.5,    loosen: 'down' },
      { path: 'minBuySellRatio5m',  step: 0.05,  min: 1.05,   max: 1.3,    loosen: 'down' },
      { path: 'minVolume5mUsd',     step: 100,   min: 200,    max: 2000,   loosen: 'down', integer: true },
      { path: 'momentum.h1MinPct',  step: 0.25,  min: 0.5,    max: 3,      loosen: 'down' },
      { path: 'momentum.h1MaxPct',  step: 1,     min: 8,      max: 15,     loosen: 'up' }
    ]
  },

  review: {
    minBucketTrades: 5 // Performance agent needs this many trades per group before suggesting
  },

  team: {
    chatKeep: 500,
    chatShow: 50
  }
};

module.exports = { CONFIG, SOL_MINT };
