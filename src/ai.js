'use strict';
/**
 * Optional AI second opinion for the CHIEF only (xAI API, key from process.env.XAI_API_KEY).
 * It can ONLY block a buy. It can never force a buy, change size or change stops.
 * Daily call cap, 15 s timeout; any failure => the team falls back to the fixed rules.
 * The API key is never logged, stored in state, or sent anywhere except api.x.ai.
 */
const { fetchJson } = require('./http');

async function chiefSecondOpinion(candidate, aiCfg, aiState, utcDayNow) {
  if (!aiCfg.enabled || !process.env.XAI_API_KEY) return { used: false, block: false, reason: 'AI disabled (no XAI_API_KEY)' };
  if (aiState.day !== utcDayNow) { aiState.day = utcDayNow; aiState.calls = 0; }
  if (aiState.calls >= aiCfg.dailyCallCap) return { used: false, block: false, reason: `AI daily cap ${aiCfg.dailyCallCap} reached – fixed rules only` };
  aiState.calls++;
  const prompt = [
    'You are a cautious risk reviewer for a PAPER trading desk on Solana memecoins.',
    'Strategy: buy a pullback inside a strong 24h uptrend once buyers return. All fixed rules already passed.',
    'You may only answer BLOCK (with a short reason) if something in the numbers looks dangerous, or ALLOW otherwise.',
    'Reply with JSON only: {"decision":"ALLOW"|"BLOCK","reason":"<max 25 words>"}',
    'Candidate numbers:',
    JSON.stringify(candidate)
  ].join('\n');
  const res = await fetchJson(aiCfg.url, {
    method: 'POST',
    timeoutMs: aiCfg.timeoutMs,
    retries: 0,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.XAI_API_KEY}` },
    body: JSON.stringify({ model: aiCfg.model, temperature: 0, max_tokens: 120, messages: [{ role: 'user', content: prompt }] })
  });
  if (!res.ok) { aiState.failures++; return { used: false, block: false, reason: `AI unavailable (${res.error}) – fixed rules decide` }; }
  try {
    const text = res.data.choices[0].message.content || '';
    const m = text.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(m ? m[0] : text);
    const block = String(parsed.decision || '').toUpperCase() === 'BLOCK';
    if (block) aiState.blocks++;
    return { used: true, block, reason: String(parsed.reason || '').slice(0, 200) };
  } catch {
    aiState.failures++;
    return { used: false, block: false, reason: 'AI reply unreadable – fixed rules decide' };
  }
}

module.exports = { chiefSecondOpinion };
