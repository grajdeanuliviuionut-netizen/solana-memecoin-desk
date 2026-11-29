# solana-memecoin-desk — PAPER trading desk (live Solana data, 11-agent team, 4-strategy test)

**What this is, in plain English:** a bot that watches real Solana memecoin markets all day and *pretends* to trade with a 2.0 SOL paper wallet. Prices, liquidity and trading costs all come from the live market (GeckoTerminal, DexScreener, RugCheck, Solana RPC as a safety fallback, Jupiter), so the paper results reflect what real trading would have cost. A team of 11 small "agents" each do one job. A **Chief** agent makes the final call on every buy, and any agent can veto. You watch it all on a web dashboard marked **PAPER**.

**What it can never do:** it has **no private key, no wallet, no transaction signing and no swap code**. The only Jupiter endpoint it calls is the *quote* endpoint (`GET /swap/v1/quote`), which says what a swap *would* return. It cannot move real money.

**Strategy, "buy the pullback in a strong trend":** only established memecoins (at least 3 days old, $150k–$3M liquidity, at least $500k of 24-h volume) that are clearly up today. It waits for an 8–20% drop from the 2-hour high, then buys only once buyers come back. It never buys breakouts or fresh launches.

---

## Quick start

Needs **Node.js 18 or newer**.

```bash
npm install
npm test          # offline tests (entry rules, exit rules, Chief veto, full paper cycle)
npm start         # the only start command; open http://localhost:3000
```

Environment variables (all optional):

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Web port. The real port is printed on start. |
| `STATE_PATH` | `/data/state.json` if a `/data` folder exists (Railway volume), otherwise `./data/state.json` | Where the paper wallet, trades, watch list and team chat are saved after every change. They are loaded again on start, so a restart loses nothing. |
| `XAI_API_KEY` | *(unset → AI off)* | Optional. Turns on the Chief's AI second opinion (xAI / Grok). It can only **block** a buy. |
| `XAI_MODEL` | `grok-4-fast-non-reasoning` | xAI model name used if the key is set. |

### Run on Windows (your PC)

1. Install Node.js LTS from https://nodejs.org (choose the "LTS" Windows installer, then click Next through the installer).
2. Unzip `solana-memecoin-desk.zip`, for example to `C:\solana-memecoin-desk`.
3. Open **PowerShell** in that folder (Shift + right-click inside the folder → "Open PowerShell window here") and run:
   ```powershell
   npm install
   npm test
   npm start
   ```
4. Open http://localhost:3000 in your browser. To stop it, press `Ctrl + C` in the PowerShell window.
5. **Keep it running and restart it automatically after a crash or reboot** (pick one):
   * **Simple:** double-click `start-windows.bat`. It restarts the bot 10 seconds after any crash. To start it at login, press `Win + R`, type `shell:startup`, and put a shortcut to `start-windows.bat` in the folder that opens.
   * **pm2:** `npm install -g pm2 pm2-windows-startup`, then `pm2 start server.js --name memecoin-desk`, `pm2 save`, `pm2-startup install`. Stop it with `pm2 stop memecoin-desk`. Logs: `pm2 logs memecoin-desk`.
6. Optional AI: before `npm start`, run `$env:XAI_API_KEY="your-key"` in the same PowerShell window. Never paste the key into chat or into the code.

### Run on Railway

1. Create a **new, separate** Railway project and deploy this repo (Railway detects Node and runs `npm start`).
2. Add a **Volume** mounted at `/data`. Nothing else to set: when a `/data` folder exists the bot saves to `/data/state.json` by itself, so the paper wallet survives redeploys. (You can still override with `STATE_PATH`.)
3. Railway sets `PORT` itself. Optionally add `XAI_API_KEY`.
4. The start command is simply `npm start`. `GET /health` returns `200 {"ok":true}` once the server is up (use it as the health check).
5. Open the generated domain to see the dashboard. The deploy log has one `[scan] ...` line per minute (see Logs below).

---

## 7-day strategy test: four strategies side by side (from 29 Nov 2026)

Four strategies run at the same time on **one shared 2.0 SOL paper wallet**. Every trade is tagged with its
strategy, and results are kept per strategy so we can see which one makes money **after all costs** (price impact
and DEX fees inside the Jupiter quotes, slippage between the two buy quotes, plus 0.0001 SOL network fee per swap).
Trades from before the test are tagged `legacy`: they stay in the history and CSV but are left out of the comparison.
The desk shows "day X of 7" and flags the test complete after 7 days; it does not stop by itself.
Momentum continuation is retired (`CONFIG.entry.momentum.enabled = false`, code kept).

| | pullback | flush rebound | big-coin range | fresh pools |
|---|---|---|---|---|
| Size | 0.1 SOL | 0.1 SOL | 0.1 SOL | 0.05 SOL |
| Round-trip cost cap (Jupiter quotes) | 0.8% | 0.8% | **0.5%** | 0.8% |
| Coins | watch list, liq $60k–3M, ≥ 1 day | watch list, liq ≥ $100k, ≥ 2 days | watch list + big-coin seeds, liq ≥ $1M | GeckoTerminal 5-min trending / new pools, 5–30 min old, liq ≥ $30k |
| Entry | 4–16% pullback + bounce (`CONFIG.entry`) | fell ≥ 12% inside 60 min **on heavy volume**; last 5 min buys/sells ≥ 1.2 and price 1–6% above the low of the drop | price in the bottom 20% of the 24h high–low range (range ≥ 3% wide) **and the 5-min candle turns up** | ≥ 150 trades since creation, buys/sells since creation ≥ 1.4 |
| Exits (after costs) | +4% / −3.5% / lock / 30-min bounce check / 60 min | +5% / −4% / out at 30 min if P&L ≤ 0 / 60-min cap | +3% or the range middle, whichever first / −2.5% / 3 h | half at +15%, the rest trails 10 points below its own peak / −10% / 45 min |

Definitions:
- **Drop** (flush): the biggest high→later-low fall in the desk's own 1-min samples of the last 60 min (needs ≥ 30 min
  of samples), or DexScreener's h1 change if that shows a bigger fall. **Low of the drop** = lowest price after that high.
- **Heavy volume** (flush): DexScreener `volume.h1 ≥ 2 × volume.h24 / 24` (the last hour traded at least twice the
  average hour of the last day).
- **24h range** (range): high/low of 24 GeckoTerminal hourly candles (SOL-priced), merged with the desk's own hourly
  high/low buckets and the current price; refreshed every 45 min per coin, at most one GeckoTerminal call per market tick.
  A GT range older than 6 h is not used. Because GeckoTerminal often answers HTTP 429 from Railway, the desk also keeps
  its own hourly buckets (coins with ≥ $500k liquidity) and uses them alone once they cover ≥ 20 h. No range = no trade.
- **5-min candle turns up** (range): candles built from own 1-min samples: the latest 5 min (plus the current price) and
  the 5 min before. Turns up = close > open AND close > previous close AND DexScreener m5 > 0.
- **Trades since creation** (fresh): DexScreener `txns.h1` buys + sells (the pool is younger than 1 h).
- **Unsellable positions**: if Jupiter answers "No routes found" for 6 sell quotes in a row (liquidity pulled), the
  rest of the position is booked at **0 SOL** (other quote failures still close at the last good quote).
- **Fresh pools LP gate** (strict, `CONFIG.strategies.fresh.lpCheck`): buy only if ≥ 90% of the pool's LP is verifiably
  locked or burned. Checked after the normal safety rules, fresh strategy only:
  1. RugCheck report → the market whose pubkey is our pool → `lp.lpLockedPct` (RugCheck covers pump AMM, Raydium,
     Meteora DAMM, Orca, … ; Meteora DLMM shows 0% because DLMM liquidity is always withdrawable → rejected).
  2. If RugCheck failed or has no LP data for the pool: Solana RPC, by the program that owns the pool account:
     - **PumpSwap** (`pAMMBay6…`): reads the pool's `lp_supply` and the LP mint's current supply; burned share =
       1 − supply / lp_supply. pump.fun graduations burn 100%; pools created by hand keep their LP (≈ 0%) → rejected.
       A pool with < 1,000,000 LP units left is treated as empty (0%).
     - **Bonding curves** (pump.fun `6EF8…`, Meteora DBC `dbci…`, Raydium LaunchLab `LanM…`): nobody can withdraw → 100%.
     - **Anything else** (Meteora DLMM / DAMM v1 / v2, Raydium AMM v4 / CPMM, Orca, …): not checked on-chain → unverified.
  3. Unverified (RPC error, unknown program, missing data) → **no buy**.
  - Counting is **once per pool**: the first rejection of a pool is posted to the team chat and counted; the same pool
    rejected again with the same outcome on later scans is not re-posted or re-counted. It is posted again only if its
    outcome changes (unverified ↔ not locked, or rejected → passes).
  - `status.strategies.fresh.lpCheck`: `uniquePoolsRejected` (distinct pools, = `total`), `notLocked` / `unverified`
    (distinct pools by latest outcome), `laterPassed`, `rawRejectedChecks` (every rejecting check, one per pool per
    scan; includes the earlier per-scan total), `uniqueSince`, `last` (last 20 outcome changes).
  - `[scan]` line: `LP_reject=` = distinct pools rejected **in that scan**; `LP_pools_rejected=` = distinct pools
    rejected **in total**.
- **Improvement cycle 2 (tightening only + fresh discovery):**
  - FRESH trades only the **canonical PumpSwap pool of a pump.fun graduate** (mint ends in `pump`): the pool address is
    derived (PDA of pool index 0, the pump.fun pool-authority, the mint and WSOL) and checked on-chain at discovery
    (owned by PumpSwap, base = mint, quote = WSOL, LP ≥ `minPoolLpSupplyRaw`, ≥ 90% of the LP burned). Market data
    (DexScreener pair = that pool, fetched by pair address if the token list does not include it), the pool age, the
    LP check and the buy / cost quotes (Jupiter `dexes=Pump.fun Amm`, every hop must be that pool) are pinned to it.
    Meteora and hand-made side pools are skipped. Sells (exits) still use Jupiter's best route so a position can always
    be closed. Discovery: 5-min trending pages 1-4 (one GT call per 2 min); a pump mint listed under another dex is
    resolved to its PumpSwap pool. `status.freshScout` shows the last scout run. No cheap feed of new PumpSwap pools
    exists (GT's dex pool list only sorts by 24h volume / tx count; pump.fun's API is 403 from servers), so a
    migration watch is not added.
  - PULLBACK: min liquidity $60k → $80k, min age 1 → 3 days; TUNER floors = the base rules (liq $80k, 24h vol $150k,
    pullback 4%, m5 0.3%, buys/sells 1.15, 5-min vol $400).
  - RANGE: TUNER can't loosen past bottom 20% / width 3% / liquidity $1M.
  - FLUSH: max 3% (was 6%) above the low, last 5-min change must be > 0, profit lock (armed at +2.5% quoted after-cost
    P&L, sells at ≤ +0.5%); TUNER floors = written rules (buys/sells 1.2, drop 12%, volume 2x, 1% off the low, $100k).
  - Saved TUNER overrides below the new floors are clamped up at start-up.
- Fresh pools safety stays strict: mint AND freeze authority revoked, top-10 holders ≤ 35% (RugCheck, then the Solana
  RPC fallback). If safety can't be verified, no buy.

Shared vs per strategy:
- **Shared** (whole desk): one wallet; max 3 open trades; max 0.3 SOL in trades; −0.2 SOL daily stop; REVIEW NEEDED
  below 1.5 SOL; the 6-h re-trade and 3-day stop-loss rules per coin.
- **Per strategy**: size, cost cap, exits, 3 losses in a row → that strategy pauses 3 h (the others keep trading),
  TUNER knobs with their own steps / floors / ceilings (`CONFIG.tuner.knobs` for pullback,
  `CONFIG.tuner.strategyKnobs` for the others), and signal counts.
- **Signals** = coins that pass a strategy's entry rules before RISK / SAFETY / COST / CHIEF. `scanPasses` counts every scan
  a coin passes; `episodes` counts a coin once each time it starts passing. Hourly buckets are kept for 8 days.
- The TUNER waits 3 h after the test start before its first loosen step, then works per strategy every hour.
  Since improvement cycle 1: it tightens a strategy one step as soon as it has 3 closed test trades averaging below 0%
  after costs (over its last ≤ 10), and it **never loosens** a strategy that is losing after costs (≥ 2 trades) or that
  is paused by its loss streak (`tuner.tightenMinTrades`, `tuner.noLoosenIfLosing`).
- **Gate memory** (`CONFIG.gateMemory`): an established coin that failed SAFETY for a structural reason (top-10 over the
  limit, mint / freeze authority not revoked) is not sent to the CHIEF again for 6 h; a fresh pool whose LP is
  verifiably NOT locked/burned is skipped for 30 min (only while it is still the coin's pool). Signals are still
  counted; the rules are unchanged; it only stops known failures from using the 8 candidate slots per scan.
  `[scan]` shows `SKIP_known_fail=` (candidates skipped this scan); `status.lastScan.skippedKnownFail` per strategy.

Where to see it: `GET /api/status` → `strategies.{pullback,flush,range,fresh}` (trades, wins, win rate, average after-cost
% and SOL per trade, P&L, open trades, pause, signals, TUNER overrides), `test` (day X of 7) and `lastScan`;
`GET /api/strategies` (the same, on its own); `GET /api/trades?strategy=flush&test=1`; the CSV has `strategy` and
`legacy` columns. The `[scan]` log line shows `SIG pullback=… flush=… range=… fresh=…`.

## Dashboard and API

* `/`: the dashboard (labelled **PAPER**). It refreshes every 3 s and shows the wallet, open trades with live after-cost P&L, one card per agent, the team chat, today's and all-time stats, the latest performance review, the health of each data source, and the CONFIG.
* `GET /api/status`: paper balance (from 2 SOL), plus cash, equity and total P&L; the config; watch-list size; last scan times; open trades with live after-cost P&L; the team chat (last 50 messages); each agent's status; and today's and all-time stats (trades, wins, win rate, average % per trade after costs, average % **without the best trade**, total SOL, best and worst trade, count of each exit reason). Also: whether buying is allowed and why, the REVIEW NEEDED flag, recent Chief decisions, veto counts, AI usage and source health.
* `GET /api/trades.csv`: every closed trade with coin, mint, opened/closed UTC, minutes held, entry and exit SOL, fees, P&L in SOL and %, exit reason, round-trip cost %, all entry numbers, and which agents approved or vetoed.
* `GET /api/reviews`: all of the Performance agent's daily reviews.
* `GET /health`: returns `200 {"ok":true}` once the server is up.

---

## The agent team (11 agents)

A buy needs an **approve** from every required agent: **TREND, BOUNCE, RISK, SAFETY and COST**. Any one of them can veto with a reason, and the Chief then has the final say. Agents report in the order cheapest-first. Once one vetoes, the Chief stops asking, so no API calls are wasted. Every report is a team-chat message with who, what, numbers and decision.

| Agent | Job | Inputs | Can approve / veto |
|---|---|---|---|
| **CHIEF** (Chief) | Receives every report and makes the final decision on each buy: approves only if all required agents approved. Re-checks the risk limits right before booking. Optional AI second opinion (see below). | All agents' reports; xAI (optional) | Final approve or veto on every buy. The AI part can only **block**. |
| **SCOUT** (Scout / discovery) | Every 10 min reads GeckoTerminal trending pools and the top 5 pages of pools by 24-h volume, waiting 2.5 s between calls. Takes each pool's base-token mint and skips SOL, USDC, USDT and liquid-staking tokens. Refreshes "last seen" for coins seen again, drops coins unseen for 6 h, and caps the list at 200. | GeckoTerminal | No vote. Decides which coins are watched. |
| **MARKET** (Market Data) | Every 60 s queries DexScreener for all watched mints, 30 per call. Per mint it keeps the SOL-quoted pair with the highest `liquidity.usd`: price in SOL, liquidity, volume m5/h1/h24, txns m5/h1, price change m5/h1/h6/h24 and pair age. Records its **own** price sample once a minute and keeps 3 h of history. Optionally backfills history (see `historyBackfill`). | DexScreener (+ GeckoTerminal candles) | No vote. Supplies the data everyone uses. |
| **TREND** (Trend Analyst) | Universe: liquidity $150k–$3M, age ≥ 3 days, 24-h volume ≥ $500k. Strong trend: h24 ≥ +15%, h6 ≥ 0%, and price above its price 3 h ago (from its own history). | Market data, price history | **Approve/veto** (required) |
| **BOUNCE** (Pullback & Bounce Detector) | Pullback: price 8–20% below its 2-h high, h1 between −15% and −4%. Bounce: m5 ≥ +0.5%, 5-min buys ≥ 1.3× sells, 5-min volume ≥ $2,000, price ≥ 1.5% above its 15-min low. | Market data, price history | **Approve/veto** (required) |
| **RISK** (Risk Manager) | Coin hygiene: not traded in the last 12 h, and no buys for 3 days after a stop loss on the coin. Account limits: max 3 open trades and 0.3 SOL in trades; daily loss stop at −0.2 SOL (UTC day); 3-hour pause after 3 losses in a row; balance under 1.5 SOL means stop buying and show **REVIEW NEEDED**. | Paper wallet, trade history | **Approve/veto** (required) |
| **SAFETY** (Safety Officer) | Tries **RugCheck first** and logs the error text if it fails (including HTTP 400 bodies). On failure it reads the same facts from Solana public RPC (`SOLANA_RPC_URL` or `https://api.mainnet-beta.solana.com`): mint and freeze authority from `getAccountInfo` (jsonParsed), and the top-10 share from `getTokenLargestAccounts` + `getTokenSupply`, not counting token accounts whose **owner** is off-curve (a PDA: pools, curves, lockers). Accounts with unknown owners are counted and kept in the share (conservative). Same limits: mint and freeze revoked, top 10 ≤ 35%. If both sources fail, it vetoes. The team chat says which source was used. Cached 30 min. | RugCheck, then Solana RPC | **Approve/veto** (required) |
| **COST** (Cost Checker) | Gets a Jupiter quote for buying with 0.1 SOL, then a quote for selling those tokens straight back. Vetoes if the round trip loses more than 1.2%. | Jupiter quote API | **Approve/veto** (required) |
| **EXECUTOR** (Paper Executor & Exit Monitor) | 5 s after the Chief approves, fetches a **second** Jupiter buy quote and books the paper buy on it (entry = tokens that second 0.1 SOL quote gives, plus a 0.0001 SOL fee). It logs the difference versus the first quote, and **cancels the buy** (and says why) if the second quote gives more than 1% fewer tokens or can't be fetched. Every 15 s it gets a **fresh** Jupiter sell quote for each open trade and computes after-cost P&L = (SOL from sell quote − fees − 0.1) / 0.1. It then applies the exits and books the paper sell. | Jupiter quote API, open trades | Can **cancel** an approved buy after the re-quote (price moved >1% against us). Decides exits strictly by the exit rules. |
| **PERFORMANCE** (Performance Reviewer) | Once per UTC day (at the day rollover) reviews the closed trades and writes plain-English notes, with numbers, on which rules and exits helped or hurt (exit reasons, cost, pullback depth, trend strength, bounce strength, liquidity, dependence on the best trade). | Closed trades, veto counts | Neither. It **only suggests** and never changes the CONFIG. |
| **TUNER** (Tuner) | Once an hour: if there was no paper buy in the last 3 hours, loosens entry knobs one step (pullback min, m5, buy/sell ratio, 5-min volume, momentum h1 range, universe liquidity and volume). If the last 10 closed trades average below 0% after costs, tightens one step (tightening wins if both apply). Hard floors: liquidity $40k, 24h volume $75k, pullback 3%, buy/sell 1.05. It **never** changes risk limits, safety, the 0.8% cost cap, trade size or paper mode. Changes live in `CONFIG.entry`, are saved in state, and are reapplied on restart so `/api/radar` and `/api/status` show the real numbers. Each change is a team-chat line with old → new. | Open/closed trades, `CONFIG.tuner` | Neither approve nor veto a buy. It only steps entry knobs within the published floors and ceilings. |

**AI (optional, Chief only):** if `XAI_API_KEY` is set, the Chief sends the candidate's numbers to xAI after all the rules have approved. The AI can answer only ALLOW or BLOCK. There is a daily cap of 100 calls and a 15 s timeout. If the AI fails, is slow, gives an unreadable answer or hits the cap, the fixed rules decide. The AI can never force a buy, change the size or change the stops.

---

## Exits (all on after-cost P&L from a fresh Jupiter sell quote)

Checked in this order every 15 s:
1. **QUOTE_FAILED**: 6 failed sell quotes in a row, so it closes at the last good quote (and logs it).
2. **TAKE_PROFIT**: P&L ≥ +7%.
3. **STOP_LOSS**: P&L ≤ −5%. The coin is then skipped for 3 days.
4. **PROFIT_LOCK**: once +4% has been reached, it never closes below +1% (it sells when P&L falls to +1%).
5. **TIME_LIMIT**: held 90 min.
6. **BOUNCE_FAILED**: after 45 min, if P&L is below +1%.

The paper sell is booked at the quoted SOL amount, so a quote that gaps through a level is booked at the worse price, just as real trading would be.

## Paper wallet accounting

* **Balance** = 2.0 SOL + the P&L of all closed trades (after quotes and fees). This is the "paper balance" used for REVIEW NEEDED.
* **Equity** = balance − SOL locked in open trades − their buy fees + the live sell-quote value of open trades − their sell fees.
* Each trade pays 0.0001 SOL network fee on the buy and 0.0001 SOL on the sell.
* Daily figures reset at 00:00 UTC.

---

## Every setting (`src/config.js`, the single CONFIG object)

Rules change **only** by editing this file and restarting. The bot never changes them itself.

| Setting | Default | Meaning |
|---|---|---|
| `paper.startBalanceSol` | 2.0 | Paper wallet start |
| `paper.tradeSizeSol` | 0.1 | SOL per paper buy |
| `paper.networkFeeSolPerSwap` | 0.0001 | Fee added per simulated swap (buy and sell) |
| `schedule.discoveryEveryMs` | 600000 | Scout every 10 min |
| `schedule.marketEveryMs` | 60000 | Market Data + entry scan every 60 s |
| `schedule.markEveryMs` | 15000 | Fresh sell quote per open trade every 15 s |
| `schedule.reviewCheckEveryMs` | 60000 | UTC day-rollover check (daily review + reset) |
| `schedule.tunerEveryMs` | 3600000 | TUNER review once an hour (plus a first look 15 s after start) |
| `http.timeoutMs` | 10000 | Shared fetch helper timeout |
| `http.retries` | 1 | Retry once on failure |
| `http.retryDelayMs` | 1000 | Wait before the retry |
| `http.backoff429Ms` | 60000 | Back-off per host after HTTP 429 |
| `http.hostGapMs` | gecko 2500, dexscreener 250, rugcheck 1000, jupiter 250 | Minimum gap between calls per host |
| `discovery.trendingUrl` | GeckoTerminal trending_pools 24h | Discovery source 1 |
| `discovery.poolsUrl` / `poolsPages` | top pools by h24 volume / 5 | Discovery source 2 (pages 1..5) |
| `discovery.maxWatchlist` | 200 | Watch-list cap |
| `discovery.dropAfterMs` | 21600000 | Drop coins unseen for 6 h |
| `discovery.skipMints` | SOL, USDC, USDT, major LSTs, PYUSD, USD1 | Never watched |
| `discovery.skipSymbolPattern` | stables, wrapped ETH/BTC, `xxxSOL` | Symbol safety net for stables/wrapped majors/LSTs |
| `market.dexscreenerUrl` / `batchSize` | tokens/v1/solana / 30 | Market data source, mints per call |
| `market.historyKeepMs` | 3 h 10 min | Own price-history length |
| `market.minSampleGapMs` | 50000 | At most one own sample per minute |
| `historyBackfill.enabled` | true | Fill missing 3-h history from GeckoTerminal 1-min candles (SOL-priced) for coins already passing universe + h24/h6 |
| `historyBackfill.maxPerTick` | 4 | Backfill calls per market tick |
| `entry.minLiquidityUsd` / `maxLiquidityUsd` | 80000 / 3000000 | Universe: pool liquidity (TUNER floor $80k) |
| `entry.minAgeDays` | 3 | Universe: pair age |
| `entry.minVolume24hUsd` | 500000 | Universe: 24-h volume |
| `entry.minH24Pct` / `minH6Pct` | 15 / 0 | Strong trend |
| `entry.requireAbovePrice3hAgo` | true | Price above its price 3 h ago |
| `entry.trendLookbackMin` / `lookbackToleranceMin` | 180 / 10 | "3 h ago" sample, ±10 min |
| `entry.pullbackMinPct` / `pullbackMaxPct` | 8 / 20 | Below 2-h high |
| `entry.highWindowMin` / `minHistoryForHighMin` | 120 / 110 | 2-h high window; history needed |
| `entry.h1MinPct` / `h1MaxPct` | −15 / −4 | h1 range |
| `entry.minM5Pct` | 0.5 | Bounce: m5 |
| `entry.minBuySellRatio5m` | 1.3 | Bounce: 5-min buys ÷ sells |
| `entry.minVolume5mUsd` | 2000 | Bounce: 5-min volume |
| `entry.minAboveLow15mPct` / `lowWindowMin` | 1.5 / 15 | Bounce: above 15-min low |
| `entry.retradeCooldownHours` | 12 | Hygiene |
| `entry.stopLossCooldownDays` | 3 | Hygiene |
| `safety.requireMintRevoked` / `requireFreezeRevoked` / `rejectRugged` | true / true / true | RugCheck rules |
| `safety.maxTop10HolderPct` | 35 | Limit on the top-10 share **without pools** |
| `safety.topHoldersCount` | 10 | How many holders are counted |
| `safety.holderListLength` | 20 | Holders kept from the report so pools can be skipped |
| `safety.excludeKnownTypes` | AMM, POOL, LIQUIDITY, EXCHANGE, CEX, DEX | `knownAccounts` types (substring match) not counted as holders |
| `safety.cacheMinutes` | 30 | RugCheck / RPC safety cache |
| `safety.rpcUrl` | `SOLANA_RPC_URL` or `https://api.mainnet-beta.solana.com` | Read-only Solana RPC used when RugCheck fails |
| `cost.slippageBps` | 150 | Jupiter quote slippage |
| `cost.maxRoundTripPct` | 1.2 | Max quote round-trip cost |
| `cost.includeNetworkFeesInRoundTrip` | false | Gate on quotes only (fees are still charged on every trade) |
| `cost.reQuoteDelayMs` | 5000 | Wait after Chief approval, then fetch the second buy quote used for entry |
| `cost.maxReQuoteTokenLossPct` | 1 | Cancel the buy if the second quote gives more than this % fewer tokens |
| `exits.takeProfitPct` / `stopLossPct` | 7 / −5 | After-cost exits |
| `exits.lockArmPct` / `lockFloorPct` | 4 / 1 | Profit lock |
| `exits.bounceCheckMin` / `bounceMinPct` | 45 / 1 | Failed-bounce exit |
| `exits.maxHoldMin` | 90 | Hard time limit |
| `exits.maxQuoteFailures` | 6 | Close at last good quote |
| `risk.maxOpenTrades` / `maxSolInTrades` | 3 / 0.3 | Exposure |
| `risk.dailyLossLimitSol` | −0.2 | Daily stop (UTC) |
| `risk.maxConsecutiveLosses` / `lossStreakPauseHours` | 3 / 3 | Loss-streak pause |
| `risk.reviewBalanceSol` | 1.5 | REVIEW NEEDED level |
| `ai.enabled` | true only if `XAI_API_KEY` is set | Chief AI second opinion (block-only) |
| `ai.model` | `XAI_MODEL` or `grok-4-fast-non-reasoning` | xAI model |
| `ai.dailyCallCap` / `timeoutMs` | 100 / 15000 | AI limits |
| `tuner.enabled` | true | TUNER on/off |
| `tuner.noBuyHours` | 3 | Loosen if no paper buy in this many hours |
| `tuner.tightenAfterTrades` | 10 | Look at this many recent closed trades |
| `tuner.tightenIfAvgPctBelow` | 0 | Tighten if their average after-cost % is below this |
| `tuner.knobs` | see `src/config.js` | Step, min (floor) and max (ceiling) for each entry knob the TUNER may move |
| `review.minBucketTrades` | 5 | Minimum trades per group before the reviewer suggests anything |
| `team.chatKeep` / `chatShow` | 500 / 50 | Team-chat messages stored / shown |

## Logs

Every agent message is printed as one line, and once per scan (every 60 s) there is a summary line, for example:

```
[scan] 2026-11-29T00:08:45.233Z watched=104 universe=4 TREND_pass=1 BOUNCE_pass=0 RISK_pass=0 SAFETY_pass=0 COST_pass=0 CHIEF_approved=0 new_trades=0 open=0 balance=2.0000 SOL
```

`TREND_pass` = coins in a strong uptrend, `BOUNCE_pass` = coins in a pullback that are bouncing; RISK / SAFETY / COST / CHIEF count how many of those candidates each agent approved in that scan.

## Reliability

* The fetch helper's 10 s timeout also covers reading the response body: a server that sent headers and then
  stalled (seen with the public Solana RPC) used to freeze the market loop for minutes.
* One shared fetch helper (`src/http.js`): 10 s timeout, retries once, backs off 60 s per host on HTTP 429, never throws. A failing source shows up as an error on that agent's card and on the source table. It never crashes the bot.
* Missing data always means **no buy**, never a guess.
* State is written atomically (temp file + rename) after every change.
* No `Math.random` anywhere.

## Notes and honest limits

* Paper fills use the quote at decision time. A real swap lands a few seconds later and can fill worse, especially in fast moves. Treat paper results as an upper bound.
* At startup, a coin needs ~3 h of price history before TREND can confirm "above price 3 h ago". `historyBackfill` fills it from real GeckoTerminal 1-minute candles for coins that already pass the other trend checks. Set `historyBackfill.enabled: false` to use only the bot's own samples.
* RugCheck's top-10 holders can include liquidity-pool accounts, so the 35% rule is strict on some coins. This is by design.
