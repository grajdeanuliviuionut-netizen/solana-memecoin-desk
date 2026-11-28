const express = require('express');
const axios = require('axios');
const path = require('path');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const VERIFIED_TOKENS = [
    { symbol: 'WIF',    mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm' },
    { symbol: 'BONK',   mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' },
    { symbol: 'POPCAT', mint: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr' },
    { symbol: 'MEW',    mint: 'MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5' },
    { symbol: 'BOME',   mint: 'ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82' },
    { symbol: 'WEN',    mint: 'WENWENvqqNya429ubCdR81ZmD69brwQaaBYY6p3LCpk' },
    { symbol: 'SLERF',  mint: '7BgBvyjrZX1YKz4oh9mjb8ZScatkkwb8DzFx7LoiVkM3' }
];

let state = {
    equity: 2.0,
    dailyPnl: 0,
    wins: 0,
    losses: 0,
    openTrade: null,
    recentTrades: [],
    agentLogs: [],
    chiefBriefing: "Systems online.",
    chiefMood: "calm",
    tradePriceHistory: [0],
    edgeRanker: VERIFIED_TOKENS.slice(0, 5).map(t => ({ token: t.symbol, dir: 'LONG', edge: (Math.random() * 5 + 1).toFixed(1) + '%' })),
    currentAgent: 'SCOUT'
};

function log(agent, message) {
    const time = new Date().toTimeString().split(' ')[0];
    state.agentLogs.unshift({ time, agent, message });
    if (state.agentLogs.length > 50) state.agentLogs.pop();
    state.currentAgent = agent;
}

async function getLivePrice(mint) {
    try {
        const url = `https://lite-api.jup.ag/price/v3?ids=${mint}`;
        const res = await axios.get(url, { timeout: 5000 });
        const data = res.data && res.data[mint];
        if (data && typeof data.usdPrice === 'number') {
            return data.usdPrice;
        }
        return null;
    } catch (error) {
        log('RISK', `Price API Error: ${error.message}`);
        return null;
    }
}

async function botLoop() {
    if (state.openTrade) {
        const trade = state.openTrade;
        const currentPrice = await getLivePrice(trade.mint);

        if (currentPrice) {
            const pnlPct = ((currentPrice - trade.entryPrice) / trade.entryPrice) * 100;
            trade.currentPnl = pnlPct;
            if (pnlPct > trade.peakPnl) trade.peakPnl = pnlPct;

            state.tradePriceHistory.push(pnlPct);
            if (state.tradePriceHistory.length > 40) state.tradePriceHistory.shift();

            log('RISK', `Monitoring ${trade.token} @ ${pnlPct.toFixed(2)}% (Price: $${currentPrice.toFixed(4)})`);

            let closeReason = null;
            if (trade.peakPnl > 15 && pnlPct <= (trade.peakPnl - 10)) closeReason = "TRAILING STOP";
            else if (pnlPct <= -10) closeReason = "STOP LOSS";
            else if (trade.ticksOpen > 120) closeReason = "TIME STOP";

            trade.ticksOpen++;

            if (closeReason) {
                log('TRADER', `CLOSED ${trade.token} @ ${pnlPct.toFixed(2)}% [${closeReason}]`);
                const solChange = (pnlPct / 100) * trade.size;
                state.dailyPnl += solChange;
                if (solChange > 0) state.wins++; else state.losses++;

                state.recentTrades.unshift({ token: trade.token, pnlPct: pnlPct, sol: solChange, reason: closeReason });
                if (state.recentTrades.length > 10) state.recentTrades.pop();

                state.openTrade = null;
                state.equity = 2.0 + state.dailyPnl;
            }
        } else {
            trade.ticksOpen++;
            if (trade.ticksOpen > 130) {
                log('TRADER', `CLOSED ${trade.token} [PRICE API FAILED]`);
                state.openTrade = null;
            }
        }
    } else {
        log('SCOUT', 'Scanning verified memecoin list...');
        const randomToken = VERIFIED_TOKENS[Math.floor(Math.random() * VERIFIED_TOKENS.length)];
        log('STRATEGIST', `Setup found for ${randomToken.symbol}`);

        const entryPrice = await getLivePrice(randomToken.mint);

        if (entryPrice) {
            log('RISK', `Quote received. Entry Price: $${entryPrice.toFixed(4)}. Approved 0.02 SOL.`);
            state.openTrade = {
                token: randomToken.symbol,
                mint: randomToken.mint,
                entryPrice: entryPrice,
                entry: 1.00,
                size: 0.02,
                currentPnl: 0,
                peakPnl: 0,
                ticksOpen: 0
            };
            state.tradePriceHistory = [0];
            log('TRADER', `PAPER BUY ${randomToken.symbol}`);
        } else {
            log('RISK', `Failed to fetch price for ${randomToken.symbol}. Aborting.`);
        }
    }
}

setInterval(botLoop, 5000);
botLoop();

app.get('/api/status', (req, res) => {
    res.json(state);
});

app.listen(process.env.PORT || 3000, () => console.log('Live desk on :3000'));