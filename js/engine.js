/**
 * Gecko Miser — decision engine.
 *
 * Pure, deterministic, dependency-free. The same file runs in the browser
 * (window.GeckoMiser) and in Node (test/engine.test.mjs), so every claim
 * the UI makes can be reproduced from a saved observation.
 *
 * The agent's job is not to predict prices. Its job is to run a small
 * Solana book under a hard data budget: free CoinGecko / GeckoTerminal
 * data first, paid x402 data only when the expected value of the extra
 * fact beats its price, and a written reason — with the exact numbers —
 * for everything it does or refuses to do.
 *
 * Nothing here trades real money. The portfolio is paper, the x402
 * payment is dry-run (the 402 quote is real; no wallet ever signs).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GeckoMiser = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CONFIG = {
    // Mandate
    network: 'solana',
    excludedSymbols: new Set([
      'SOL', 'WSOL', 'USDC', 'USDT', 'USDS', 'USD1', 'PYUSD', 'CASH',
      'WETH', 'ETH', 'WBTC', 'BTC', 'CBTC', 'JITOSOL', 'MSOL', 'BSOL',
      'ZEC', 'XRP', 'ADA', 'DOGE', 'LINK', 'LTC', 'BCH', 'DOT', 'AVAX', 'HYPE',
    ]),
    // Hard kill-switches. A pool that trips one is refused, in writing.
    minLiquidityUsd: 30_000,
    minAgeHours: 2,
    maxTurnover24h: 20,        // volume24h / liquidity — churn beyond credible depth
    minUniqueTraders24h: 50,
    maxFdvToLiquidity: 90,
    fallingKnife24hPct: -45,
    // Scoring / entry
    entryThreshold: 68,
    borderlineBand: 8,         // ± points around the threshold = "worth a second fact"
    exitScore: 50,
    // Depth and age can make a falling token look respectable. Entry
    // additionally requires the windows to be net positive: at least
    // 11 of the 20 momentum points.
    minMomentumPoints: 11,
    // Paper book
    startingCashUsd: 10_000,
    maxPositions: 5,
    maxNewPerCycle: 2,
    maxPositionPctEquity: 0.10,
    maxPositionPctLiquidity: 0.003,  // never pretend we can exit more than 0.3% of the pool
    minPositionUsd: 50,
    cashReservePct: 0.20,
    stopLossPct: -12,
    takeProfitPct: 25,
    liquidityCollapsePct: -40,
    // Data budget: the whole point of the product.
    // $0.10/day buys 20 x402 calls at the quoted $0.005, against ~480
    // possible cycles a day — so paid data is genuinely scarce and has
    // to be rationed, not sprayed.
    dataBudgetUsdPerDay: 0.10,
    x402FallbackPriceUsd: 0.005,
    maxPaidApprovalsPerCycle: 1,
    quoteCooldownHours: 2,     // never re-buy facts about the same pool inside 2h
    // Value-of-information assumptions, stated plainly so they can be argued with:
    // a fuller Pro token record is assumed to cut the chance of a bad
    // borderline decision by at most 6 percentage points, and a bad
    // decision is assumed to cost 8% of the position before the stop.
    voiMaxErrorReduction: 0.06,
    voiLossGivenError: 0.08,
    voiHurdleMultiple: 3,      // expected value must beat 3x the shadow cost
    gradeMinAgeSeconds: 90,
  };

  /* ---------------------------------------------------------- helpers */

  const num = (v) => {
    const n = typeof v === 'string' ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
  };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const round = (v, d = 2) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);

  function fmtUsd(v, digits) {
    if (v == null || !Number.isFinite(v)) return '—';
    const abs = Math.abs(v);
    if (digits == null) digits = abs === 0 ? 2 : abs >= 1000 ? 0 : abs >= 0.1 ? 2 : abs >= 0.01 ? 4 : 6;
    if (abs >= 1e12) return '$' + (v / 1e12).toFixed(2) + 'T';
    if (abs >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    if (abs >= 1e6) return '$' + (v / 1e6).toFixed(2) + 'M';
    if (abs >= 100_000) return '$' + Math.round(v / 1000) + 'k';
    return '$' + v.toLocaleString('en-US', {
      minimumFractionDigits: digits, maximumFractionDigits: digits,
    });
  }
  const fmtPct = (v, d = 1) =>
    v == null || !Number.isFinite(v) ? '—' : (v > 0 ? '+' : '') + v.toFixed(d) + '%';
  const fmtInt = (v) => (v == null ? '—' : Math.round(v).toLocaleString('en-US'));

  function ageLabel(hours) {
    if (hours == null) return '—';
    if (hours < 1) return Math.max(1, Math.round(hours * 60)) + 'm old';
    if (hours < 72) return hours.toFixed(1) + 'h old';
    return Math.round(hours / 24) + 'd old';
  }

  /* ------------------------------------------------- normalise inputs */

  /**
   * Turn raw GeckoTerminal pool payloads (trending + new) into one clean
   * universe: one row per base token, keeping its deepest pool.
   */
  function normalizePools(payloads, observedAt) {
    const byToken = new Map();
    for (const { payload, source } of payloads) {
      if (!payload || !Array.isArray(payload.data)) continue;
      const included = new Map((payload.included || []).map((x) => [x.id, x]));
      for (const item of payload.data) {
        const a = item.attributes || {};
        const base = included.get(item.relationships?.base_token?.data?.id)?.attributes || {};
        const quote = included.get(item.relationships?.quote_token?.data?.id)?.attributes || {};
        const tokenAddress = base.address || null;
        if (!tokenAddress) continue;
        const tx = (w) => a.transactions?.[w] || {};
        const pool = {
          poolAddress: a.address,
          tokenAddress,
          symbol: base.symbol || (a.name || '?').split('/')[0].trim(),
          name: base.name || a.name || 'Unknown',
          quoteSymbol: quote.symbol || '',
          dex: item.relationships?.dex?.data?.id || 'unknown DEX',
          coingeckoCoinId: base.coingecko_coin_id || null,
          imageUrl: base.image_url || null,
          source,
          priceUsd: num(a.base_token_price_usd),
          liquidityUsd: num(a.reserve_in_usd),
          fdvUsd: num(a.fdv_usd),
          marketCapUsd: num(a.market_cap_usd) || null,
          createdAt: a.pool_created_at || null,
          ageHours: a.pool_created_at
            ? (observedAt - Date.parse(a.pool_created_at)) / 3_600_000 : null,
          volume: {
            h1: num(a.volume_usd?.h1), h6: num(a.volume_usd?.h6), h24: num(a.volume_usd?.h24),
          },
          change: {
            m15: num(a.price_change_percentage?.m15),
            h1: num(a.price_change_percentage?.h1),
            h6: num(a.price_change_percentage?.h6),
            h24: num(a.price_change_percentage?.h24),
          },
          trades24h: {
            buys: num(tx('h24').buys) ?? 0, sells: num(tx('h24').sells) ?? 0,
            buyers: num(tx('h24').buyers) ?? 0, sellers: num(tx('h24').sellers) ?? 0,
            uniqueTraders: num(tx('h24').unique_traders) ?? 0,
          },
          trades1h: {
            buys: num(tx('h1').buys) ?? 0, sells: num(tx('h1').sells) ?? 0,
            uniqueTraders: num(tx('h1').unique_traders) ?? 0,
          },
        };
        pool.turnover24h = pool.liquidityUsd > 0 && pool.volume.h24 != null
          ? pool.volume.h24 / pool.liquidityUsd : null;
        pool.fdvToLiquidity = pool.liquidityUsd > 0 && pool.fdvUsd
          ? pool.fdvUsd / pool.liquidityUsd : null;
        const seen = byToken.get(tokenAddress);
        if (!seen || (pool.liquidityUsd || 0) > (seen.liquidityUsd || 0)) {
          byToken.set(tokenAddress, pool);
        }
      }
    }
    return [...byToken.values()];
  }

  /** Market regime from CoinGecko /global + /simple/price + /search/trending. */
  function readRegime(observation) {
    const g = observation.global?.data || {};
    const sol = observation.solPrice?.solana || {};
    const globalChange = num(g.market_cap_change_percentage_24h_usd);
    const solChange = num(sol.usd_24h_change);
    const riskOff = (globalChange != null && globalChange <= -3) ||
                    (solChange != null && solChange <= -6);
    const riskOn = !riskOff && globalChange != null && globalChange >= 2;
    return {
      totalMarketCapUsd: num(g.total_market_cap?.usd),
      totalVolumeUsd: num(g.total_volume?.usd),
      globalChange24hPct: globalChange,
      solDominancePct: num(g.market_cap_percentage?.sol),
      activeCryptocurrencies: num(g.active_cryptocurrencies),
      solPriceUsd: num(sol.usd),
      solChange24hPct: solChange,
      trendingCoins: (observation.trending?.coins || []).slice(0, 7)
        .map((c) => c.item?.symbol).filter(Boolean),
      trendingCategories: (observation.trending?.categories || []).slice(0, 3).map((c) => ({
        name: c.name, change1hPct: num(c.market_cap_1h_change),
      })),
      stance: riskOff ? 'risk-off' : riskOn ? 'risk-on' : 'neutral',
      // In a falling tape the bar goes up and size comes down. Written
      // down here, applied everywhere, no discretion.
      entryThreshold: CONFIG.entryThreshold + (riskOff ? 3 : 0),
      sizeMultiplier: riskOff ? 0.5 : 1,
    };
  }

  /* ---------------------------------------------------------- scoring */

  function killSwitches(p) {
    const kills = [];
    if (CONFIG.excludedSymbols.has(String(p.symbol).toUpperCase())) {
      kills.push(`outside mandate — ${p.symbol} is a stablecoin/wrapped major, not a long-tail Solana token`);
    }
    if (p.priceUsd == null || p.priceUsd <= 0) kills.push('no usable price from the API');
    if (p.liquidityUsd == null || p.liquidityUsd < CONFIG.minLiquidityUsd) {
      kills.push(`liquidity ${fmtUsd(p.liquidityUsd)} is below the ${fmtUsd(CONFIG.minLiquidityUsd)} floor — we could not exit cleanly`);
    }
    if (p.ageHours != null && p.ageHours < CONFIG.minAgeHours) {
      kills.push(`pool is ${ageLabel(p.ageHours)} — too young to tell demand from a launch script`);
    }
    if (p.turnover24h != null && p.turnover24h > CONFIG.maxTurnover24h) {
      kills.push(`24h volume is ${p.turnover24h.toFixed(1)}x the pool's entire liquidity (${fmtUsd(p.volume.h24)} through ${fmtUsd(p.liquidityUsd)}) — churn that deep is not credible demand`);
    }
    if (p.trades24h.uniqueTraders < CONFIG.minUniqueTraders24h) {
      kills.push(`only ${fmtInt(p.trades24h.uniqueTraders)} unique traders in 24h — a crowd this thin can be one wallet`);
    }
    if (p.fdvToLiquidity != null && p.fdvToLiquidity > CONFIG.maxFdvToLiquidity) {
      kills.push(`FDV is ${p.fdvToLiquidity.toFixed(0)}x liquidity — the exit door is far smaller than the valuation`);
    }
    if (p.change.h24 != null && p.change.h24 < CONFIG.fallingKnife24hPct) {
      kills.push(`down ${fmtPct(p.change.h24)} in 24h — the agent does not catch falling knives`);
    }
    return kills;
  }

  /**
   * 0–100, five auditable components. Every component keeps the raw
   * numbers it was computed from, so the UI (and a judge) can re-derive it.
   */
  function scorePool(p) {
    const parts = {};

    // Depth (25): log scale, $30k floor → $2M full marks.
    parts.depth = p.liquidityUsd > 0
      ? 25 * clamp(Math.log10(p.liquidityUsd / 30_000) / Math.log10(2_000_000 / 30_000), 0, 1)
      : 0;

    // Breadth of demand (20): how many distinct people, and which way they lean.
    const uniq = p.trades24h.uniqueTraders;
    const buys = p.trades24h.buys, sells = p.trades24h.sells;
    const buyShare = buys + sells > 0 ? buys / (buys + sells) : 0.5;
    parts.breadth =
      12 * clamp(Math.log10(Math.max(uniq, 1) / 50) / Math.log10(5000 / 50), 0, 1) +
      8 * clamp((buyShare - 0.38) / (0.62 - 0.38), 0, 1);

    // Momentum quality (20): agreement across windows beats one vertical candle.
    // tanh keeps a +1,300% day from buying the whole score.
    const m = (v, scale) => (v == null ? 0 : Math.tanh(v / scale));
    const rawMomentum = 0.35 * m(p.change.h1, 8) + 0.35 * m(p.change.h6, 20) +
                        0.30 * m(p.change.h24, 45);
    parts.momentum = 20 * clamp(0.5 + rawMomentum / 2, 0, 1);
    if (p.change.h24 != null && p.change.h24 > 150) {
      parts.momentum -= 5; // parabolic: the easy money already left
    }
    parts.momentum = clamp(parts.momentum, 0, 20);

    // Turnover health (15): a pool should trade, not spin. Peak around 0.5–3x/day.
    const t = p.turnover24h;
    parts.turnover = t == null ? 0
      : t < 0.5 ? 15 * clamp(t / 0.5, 0, 1) * 0.75 + 2
      : t <= 3 ? 15
      : 15 * clamp(1 - Math.log10(t / 3) / Math.log10(20 / 3), 0, 1);

    // Structure (20): survived a while, valuation anchored to real depth,
    // and CoinGecko actually knows what this token is.
    parts.structure =
      8 * clamp(Math.log10(Math.max(p.ageHours || 0, 1) / 2) / Math.log10(24 * 60 / 2), 0, 1) +
      (p.fdvToLiquidity == null ? 3
        : 8 * clamp(1 - Math.log10(Math.max(p.fdvToLiquidity, 1) / 3) / Math.log10(90 / 3), 0, 1)) +
      (p.coingeckoCoinId ? 4 : 0);

    const score = Object.values(parts).reduce((s, v) => s + v, 0);
    return {
      score: round(clamp(score, 0, 100), 1),
      parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, round(v, 1)])),
      buyShare: round(buyShare, 3),
    };
  }

  /** What the free data does NOT settle about this pool, 0–1, with reasons. */
  function informationGap(p) {
    const gaps = [];
    let gap = 0.1; // there is always something a fresher Pro record could add
    if (p.marketCapUsd == null) { gap += 0.25; gaps.push('no market cap in the free record'); }
    if (!p.coingeckoCoinId) { gap += 0.2; gaps.push('token is not mapped to a CoinGecko coin id'); }
    if (p.change.h1 != null && p.change.h6 != null &&
        Math.sign(p.change.h1) !== Math.sign(p.change.h6) && Math.abs(p.change.h6) > 3) {
      gap += 0.2;
      gaps.push(`windows disagree (1h ${fmtPct(p.change.h1)} vs 6h ${fmtPct(p.change.h6)})`);
    }
    if (p.ageHours != null && p.ageHours < 72) {
      gap += 0.15; gaps.push(`pool is only ${ageLabel(p.ageHours)}`);
    }
    if (p.fdvToLiquidity != null && p.fdvToLiquidity > 20) {
      gap += 0.1; gaps.push(`FDV/liquidity is ${p.fdvToLiquidity.toFixed(1)}x`);
    }
    const trades = p.trades24h.buys + p.trades24h.sells;
    if (p.trades24h.uniqueTraders > 0 && trades / p.trades24h.uniqueTraders > 8) {
      gap += 0.1;
      gaps.push(`${(trades / p.trades24h.uniqueTraders).toFixed(1)} trades per unique trader — bot-heavy tape`);
    }
    return { gap: round(clamp(gap, 0, 1), 2), gaps };
  }

  function evidenceLine(p) {
    return [
      `liquidity ${fmtUsd(p.liquidityUsd)}`,
      `24h volume ${fmtUsd(p.volume.h24)} (${p.turnover24h == null ? '—' : p.turnover24h.toFixed(2) + 'x'} depth)`,
      `${fmtInt(p.trades24h.uniqueTraders)} unique traders`,
      `buys/sells ${fmtInt(p.trades24h.buys)}/${fmtInt(p.trades24h.sells)}`,
      `1h ${fmtPct(p.change.h1)}, 6h ${fmtPct(p.change.h6)}, 24h ${fmtPct(p.change.h24)}`,
      ageLabel(p.ageHours),
    ].join(' · ');
  }

  /* ------------------------------------------- the data-spend decision */

  /**
   * Should the agent pay for one more fact about this candidate?
   *
   * Free data that already decides the question is worth $0 of paid data.
   * Near the entry threshold, uncertainty is real, so we price it:
   *
   *   EVI = position$ x uncertainty x informationGap
   *         x maxErrorReduction x lossGivenError
   *
   * and compare it with the *shadow cost* of a call — the quoted price
   * scaled by scarcity, because $0.10/day against hundreds of cycles
   * means spending a call now is also choosing not to spend it later.
   */
  function dataSpendDecision({ candidate, threshold, quote, budget, positionUsd, alreadyQuoted }) {
    const price = quote?.priceUsd ?? CONFIG.x402FallbackPriceUsd;
    const remaining = round(budget.totalUsd - budget.approvedUsd, 4);
    const remainingCalls = Math.max(0, Math.floor(remaining / price));
    const scarcity = remainingCalls > 0
      ? clamp(60 / remainingCalls, 1, 12) : 12; // ~60 borderline calls compete for the day's budget
    const shadowCost = price * scarcity;

    const base = {
      symbol: candidate.symbol,
      tokenAddress: candidate.tokenAddress,
      score: candidate.score,
      threshold,
      quotedPriceUsd: price,
      shadowCostUsd: round(shadowCost, 4),
      budgetRemainingUsd: remaining,
      endpoint: `https://pro-api.coingecko.com/api/v3/x402/onchain/networks/solana/tokens/${candidate.tokenAddress}`,
    };

    if (candidate.kills.length) {
      return { ...base, action: 'skip', eviUsd: 0,
        reason: `Refused to pay: ${candidate.symbol} already fails a hard rule (${candidate.kills[0]}). A paid fact cannot rehabilitate it.` };
    }
    const distance = candidate.score - threshold;
    if (Math.abs(distance) > CONFIG.borderlineBand) {
      return { ...base, action: 'skip', eviUsd: 0,
        reason: distance > 0
          ? `Refused to pay: ${candidate.symbol} scores ${candidate.score} against a ${threshold} bar — the free data already decides it. Paying ${fmtUsd(price, 3)} to feel better is not information.`
          : `Refused to pay: ${candidate.symbol} scores ${candidate.score}, ${Math.abs(distance).toFixed(1)} points under the ${threshold} bar. One more fact will not close a gap that wide.` };
    }
    if (alreadyQuoted) {
      return { ...base, action: 'skip', eviUsd: 0,
        reason: `Refused to pay again: the agent already priced a fact about ${candidate.symbol} inside the last ${CONFIG.quoteCooldownHours}h. Facts have a shelf life; this one has not expired.` };
    }

    const p = 1 / (1 + Math.exp(-distance / 4));       // P(this is really an entry)
    const uncertainty = 4 * p * (1 - p);              // 1.0 exactly at the threshold
    const { gap, gaps } = informationGap(candidate);
    const evi = positionUsd * uncertainty * gap *
                CONFIG.voiMaxErrorReduction * CONFIG.voiLossGivenError;
    const detail = {
      ...base,
      uncertainty: round(uncertainty, 3),
      informationGap: gap,
      gaps,
      positionUsd: round(positionUsd, 2),
      eviUsd: round(evi, 4),
      hurdleUsd: round(shadowCost * CONFIG.voiHurdleMultiple, 4),
    };

    if (remaining < price) {
      return { ...detail, action: 'skip',
        reason: `Wanted the fact, could not afford it: ${candidate.symbol} is borderline (${candidate.score} vs ${threshold}) and the expected value is ${fmtUsd(round(evi, 4), 3)}, but the day's data budget is spent (${fmtUsd(budget.approvedUsd, 3)} of ${fmtUsd(budget.totalUsd, 2)}). The agent lowers its confidence instead of inventing certainty.` };
    }
    if (evi < shadowCost * CONFIG.voiHurdleMultiple) {
      return { ...detail, action: 'skip',
        reason: `Refused to pay: ${candidate.symbol} is borderline (${candidate.score} vs ${threshold}), but the extra fact is worth about ${fmtUsd(round(evi, 4), 3)} against a ${fmtUsd(shadowCost * CONFIG.voiHurdleMultiple, 3)} hurdle (${fmtUsd(price, 3)} quote, x${scarcity.toFixed(1)} scarcity, x${CONFIG.voiHurdleMultiple} margin). ${gaps.length ? 'Open questions: ' + gaps.join('; ') + '.' : 'The free record is unusually complete.'} Not enough doubt to spend a scarce call.` };
    }
    return { ...detail, action: 'approve-dry-run',
      reason: `Approved ${fmtUsd(price, 3)} of data budget: ${candidate.symbol} sits at ${candidate.score} against a ${threshold} bar, where a wrong call on a ${fmtUsd(positionUsd)} paper position is most likely. Expected value of the fact ≈ ${fmtUsd(round(evi, 4), 3)} vs a ${fmtUsd(shadowCost * CONFIG.voiHurdleMultiple, 3)} hurdle. Open questions the Pro token record would settle: ${gaps.join('; ') || 'freshness of the free record'}. Dry-run — the 402 quote is live, no payment is executed, so the agent acts on free data and says so.` };
  }

  /* ------------------------------------------------------------ state */

  function freshState(now) {
    return {
      version: 1,
      createdAt: now,
      cashUsd: CONFIG.startingCashUsd,
      positions: [],
      closed: [],
      journal: [],
      ledger: [],
      decisions: [],
      budget: { day: new Date(now).toISOString().slice(0, 10),
                totalUsd: CONFIG.dataBudgetUsdPerDay, approvedUsd: 0, approvals: 0, refusals: 0 },
      quotedPools: {},
      cycles: 0,
      lastCycleAt: null,
      benchmark: null,
    };
  }

  function equityUsd(state) {
    return state.cashUsd + state.positions.reduce(
      (s, p) => s + p.qty * (p.lastPriceUsd ?? p.entryPriceUsd), 0);
  }

  function positionSizeUsd(state, candidate, regime) {
    const equity = equityUsd(state);
    const conviction = clamp((candidate.score - 58) / 30, 0.25, 1);
    const wanted = equity * CONFIG.maxPositionPctEquity * conviction * regime.sizeMultiplier;
    const depthCap = (candidate.liquidityUsd || 0) * CONFIG.maxPositionPctLiquidity;
    const spendable = Math.max(0, state.cashUsd - equity * CONFIG.cashReservePct);
    return {
      usd: round(Math.min(wanted, depthCap, spendable), 2),
      wanted: round(wanted, 2), depthCap: round(depthCap, 2), spendable: round(spendable, 2),
    };
  }

  /* ------------------------------------------------------------- cycle */

  /**
   * One full autonomous cycle. Mutates a clone of `state` and returns it
   * with a report the UI can render without recomputing anything.
   *
   * observation: { observedAt(ms), mode, trendingPools, newPools,
   *                trending, global, solPrice }
   * quote:       { priceUsd, httpStatus, confirmedAt, termsSource, accepts }
   */
  function runCycle(inputState, observation, quote) {
    const state = JSON.parse(JSON.stringify(inputState));
    const now = observation.observedAt;
    const regime = readRegime(observation);

    // Daily data budget rolls over on the UTC day of the observation.
    const day = new Date(now).toISOString().slice(0, 10);
    if (state.budget.day !== day) {
      state.budget = { day, totalUsd: CONFIG.dataBudgetUsdPerDay,
                       approvedUsd: 0, approvals: 0, refusals: 0 };
    }
    if (!state.benchmark && regime.solPriceUsd) {
      state.benchmark = { startAt: now, startSolPriceUsd: regime.solPriceUsd,
                          startEquityUsd: equityUsd(state) };
    }

    const pools = normalizePools([
      { payload: observation.trendingPools, source: 'trending' },
      { payload: observation.newPools, source: 'new' },
    ], now);
    const evaluated = pools.map((p) => {
      const kills = killSwitches(p);
      const { score, parts, buyShare } = scorePool(p);
      return { ...p, kills, score, parts, buyShare, evidence: evidenceLine(p) };
    }).sort((a, b) => (a.kills.length - b.kills.length) || (b.score - a.score));
    const byToken = new Map(evaluated.map((p) => [p.tokenAddress, p]));

    const events = [];
    const say = (kind, title, body, extra = {}) =>
      events.push({ at: now, cycle: state.cycles + 1, kind, title, body, ...extra });

    /* GRADE — settle old scores before making new claims. */
    const grades = [];
    for (const d of state.decisions) {
      if (d.gradedAt || (now - d.at) / 1000 < CONFIG.gradeMinAgeSeconds) continue;
      const seen = byToken.get(d.tokenAddress);
      if (!seen || !seen.priceUsd || !d.priceUsd) continue;
      const movePct = (seen.priceUsd / d.priceUsd - 1) * 100;
      const solMovePct = d.solPriceUsd && regime.solPriceUsd
        ? (regime.solPriceUsd / d.solPriceUsd - 1) * 100 : null;
      d.gradedAt = now;
      d.movePct = round(movePct, 2);
      d.solMovePct = round(solMovePct, 2);
      d.horizonMinutes = round((now - d.at) / 60000, 1);
      // An entry is right if it made paper money; a refusal is right if
      // the thing we refused did not run away from us. Both are shown.
      d.correct = d.action === 'enter' ? movePct > 0 : movePct <= 2;
      grades.push(d);
    }
    if (grades.length) {
      const right = grades.filter((g) => g.correct).length;
      say('grade', `Graded ${grades.length} earlier decision${grades.length > 1 ? 's' : ''} — ${right} right, ${grades.length - right} wrong`,
        grades.map((g) =>
          `${g.symbol}: ${g.action === 'enter' ? 'entered' : 'refused'} at ${fmtUsd(g.priceUsd)}, ` +
          `${fmtPct(g.movePct, 2)} over ${g.horizonMinutes}m (SOL ${fmtPct(g.solMovePct, 2)}) — ${g.correct ? 'call stands' : 'call was wrong'}.`
        ).join(' '));
    }

    /* ACT, part 1 — exits before entries, always. */
    const exits = [];
    state.positions = state.positions.filter((pos) => {
      const seen = byToken.get(pos.tokenAddress);
      if (seen?.priceUsd) {
        pos.lastPriceUsd = seen.priceUsd;
        pos.lastSeenAt = now;
        pos.lastScore = seen.score;
        pos.lastLiquidityUsd = seen.liquidityUsd;
      }
      const pnlPct = (pos.lastPriceUsd / pos.entryPriceUsd - 1) * 100;
      const liqChange = pos.lastLiquidityUsd && pos.entryLiquidityUsd
        ? (pos.lastLiquidityUsd / pos.entryLiquidityUsd - 1) * 100 : null;
      let why = null;
      if (seen && pnlPct <= CONFIG.stopLossPct) why = `stop-loss: ${fmtPct(pnlPct)} from entry`;
      else if (seen && pnlPct >= CONFIG.takeProfitPct) why = `take-profit: ${fmtPct(pnlPct)} from entry — the miser takes the money`;
      else if (seen && liqChange != null && liqChange <= CONFIG.liquidityCollapsePct) {
        why = `liquidity collapsed ${fmtPct(liqChange)} since entry (${fmtUsd(pos.entryLiquidityUsd)} → ${fmtUsd(pos.lastLiquidityUsd)})`;
      } else if (seen && (seen.kills.length || seen.score < CONFIG.exitScore)) {
        why = seen.kills.length ? `now trips a hard rule: ${seen.kills[0]}`
                                : `score fell to ${seen.score}, under the ${CONFIG.exitScore} hold line`;
      }
      if (!why) return true;
      const proceeds = round(pos.qty * pos.lastPriceUsd, 2);
      state.cashUsd = round(state.cashUsd + proceeds, 2);
      const closed = { ...pos, closedAt: now, exitPriceUsd: pos.lastPriceUsd,
                       proceedsUsd: proceeds, pnlUsd: round(proceeds - pos.costUsd, 2),
                       pnlPct: round(pnlPct, 2), exitReason: why };
      state.closed.unshift(closed);
      exits.push(closed);
      say('exit', `Closed ${pos.symbol} — ${fmtPct(pnlPct)} (${fmtUsd(closed.pnlUsd)} paper)`,
        `${why}. Entered ${fmtUsd(pos.costUsd)} at ${fmtUsd(pos.entryPriceUsd)}, out at ${fmtUsd(pos.lastPriceUsd)}. Paper only; no order was sent anywhere.`);
      return false;
    });

    /* DECIDE ON DATA SPEND — price one fact, in public. */
    const held = new Set(state.positions.map((p) => p.tokenAddress));
    const candidates = evaluated.filter((p) => !held.has(p.tokenAddress));
    const threshold = regime.entryThreshold;
    for (const p of evaluated) {
      p.momentumGate = p.parts.momentum >= CONFIG.minMomentumPoints;
      p.verdict = p.kills.length ? 'refused'
        : !p.momentumGate ? 'no momentum'
        : p.score >= threshold ? 'entry grade'
        : Math.abs(p.score - threshold) <= CONFIG.borderlineBand ? 'borderline' : 'too weak';
    }
    const borderline = candidates.filter((p) =>
      !p.kills.length && p.momentumGate &&
      Math.abs(p.score - threshold) <= CONFIG.borderlineBand);
    // Price the fact where doubt is highest: the eligible pool closest
    // to the line, not simply the highest score.
    const focus = [...borderline].sort((a, b) =>
        Math.abs(a.score - threshold) - Math.abs(b.score - threshold))[0]
      || candidates.find((p) => !p.kills.length && p.momentumGate)
      || candidates.find((p) => !p.kills.length) || candidates[0] || null;

    let spend = null;
    if (focus) {
      const sizing = positionSizeUsd(state, focus, regime);
      const lastQuoted = state.quotedPools[focus.tokenAddress];
      spend = dataSpendDecision({
        candidate: focus, threshold, quote, budget: state.budget,
        positionUsd: Math.max(sizing.usd, CONFIG.minPositionUsd),
        alreadyQuoted: lastQuoted != null &&
          (now - lastQuoted) < CONFIG.quoteCooldownHours * 3_600_000,
      });
      spend.at = now;
      spend.cycle = state.cycles + 1;
      spend.quoteHttpStatus = quote?.httpStatus ?? null;
      spend.quoteTermsSource = quote?.termsSource ?? 'unknown';
      if (spend.action === 'approve-dry-run') {
        state.budget.approvedUsd = round(state.budget.approvedUsd + spend.quotedPriceUsd, 4);
        state.budget.approvals += 1;
        state.quotedPools[focus.tokenAddress] = now;
      } else {
        state.budget.refusals += 1;
      }
      state.ledger.unshift(spend);
      say(spend.action === 'approve-dry-run' ? 'spend' : 'refuse',
        spend.action === 'approve-dry-run'
          ? `Data budget: approved ${fmtUsd(spend.quotedPriceUsd, 3)} for ${focus.symbol} (dry-run)`
          : `Data budget: kept the ${fmtUsd(spend.quotedPriceUsd, 3)} — ${focus.symbol}`,
        spend.reason);
    }

    /* ACT, part 2 — entries the free data can defend. */
    const entries = [];
    for (const c of candidates) {
      if (entries.length >= CONFIG.maxNewPerCycle) break;
      if (state.positions.length >= CONFIG.maxPositions) break;
      if (c.kills.length || !c.momentumGate || c.score < threshold) continue;
      // A borderline pool whose paid fact was approved but (dry-run) never
      // arrived does not get the benefit of the doubt.
      const unpaidDoubt = spend && spend.tokenAddress === c.tokenAddress &&
                          spend.action === 'approve-dry-run' && c.score < threshold + 3;
      if (unpaidDoubt) {
        say('watch', `Watching ${c.symbol}, not buying it`,
          `It clears the bar at ${c.score} vs ${threshold}, but only just, and the fact that would settle it was approved in dry-run and never delivered. The agent does not spend paper money on evidence it does not have. ${c.evidence}.`);
        continue;
      }
      const sizing = positionSizeUsd(state, c, regime);
      if (sizing.usd < CONFIG.minPositionUsd) {
        say('watch', `Skipped ${c.symbol} — size too small to matter`,
          `Score ${c.score}, but 0.3% of its ${fmtUsd(c.liquidityUsd)} liquidity caps us at ${fmtUsd(sizing.depthCap)}, under the ${fmtUsd(CONFIG.minPositionUsd)} minimum. ${c.evidence}.`);
        continue;
      }
      const pos = {
        poolAddress: c.poolAddress, tokenAddress: c.tokenAddress,
        symbol: c.symbol, name: c.name, dex: c.dex, coingeckoCoinId: c.coingeckoCoinId,
        entryAt: now, entryPriceUsd: c.priceUsd, lastPriceUsd: c.priceUsd,
        lastSeenAt: now, qty: sizing.usd / c.priceUsd, costUsd: sizing.usd,
        entryScore: c.score, lastScore: c.score,
        entryLiquidityUsd: c.liquidityUsd, lastLiquidityUsd: c.liquidityUsd,
      };
      state.cashUsd = round(state.cashUsd - sizing.usd, 2);
      state.positions.push(pos);
      held.add(c.tokenAddress);
      entries.push(pos);
      state.decisions.unshift({
        at: now, cycle: state.cycles + 1, action: 'enter', symbol: c.symbol,
        tokenAddress: c.tokenAddress, priceUsd: c.priceUsd, score: c.score,
        solPriceUsd: regime.solPriceUsd, gradedAt: null,
      });
      say('enter', `Paper-bought ${fmtUsd(sizing.usd)} of ${c.symbol} — score ${c.score}/${threshold}`,
        `${c.evidence}. Size was capped by ${sizing.depthCap <= sizing.wanted
          ? `pool depth (0.3% of ${fmtUsd(c.liquidityUsd)} = ${fmtUsd(sizing.depthCap)})`
          : `conviction (${fmtUsd(sizing.wanted)} of equity)`}` +
        `${regime.stance === 'risk-off' ? ', halved because the tape is risk-off' : ''}. ` +
        `Stop ${CONFIG.stopLossPct}%, take-profit +${CONFIG.takeProfitPct}%, or out if the score breaks ${CONFIG.exitScore}.`);
    }

    // Record the loudest refusals too — an agent that only logs its buys
    // is marketing, not accountability.
    const refused = candidates.filter((p) =>
      p.kills.length && p.source === 'trending' &&
      !p.kills[0].startsWith('outside mandate')).slice(0, 3);
    for (const c of refused) {
      if (!state.decisions.some((d) => d.tokenAddress === c.tokenAddress && !d.gradedAt)) {
        state.decisions.unshift({
          at: now, cycle: state.cycles + 1, action: 'refuse', symbol: c.symbol,
          tokenAddress: c.tokenAddress, priceUsd: c.priceUsd, score: c.score,
          solPriceUsd: regime.solPriceUsd, gradedAt: null,
        });
      }
    }
    if (refused.length) {
      say('refuse', `Refused ${refused.map((c) => c.symbol).join(', ')}`,
        refused.map((c) => `${c.symbol}: ${c.kills[0]}.`).join(' '));
    }
    if (!entries.length && !exits.length) {
      const best = candidates.find((p) => !p.kills.length && p.momentumGate) || candidates.find((p) => !p.kills.length);
      say('hold', 'No trade this cycle — cash is also a position',
        best
          ? `Best surviving candidate was ${best.symbol} at ${best.score} against a ${threshold} bar (${regime.stance} tape). ${best.evidence}. The agent would rather explain a quiet cycle than manufacture activity.`
          : 'Every pool in the universe tripped a hard rule this cycle.');
    }

    state.cycles += 1;
    state.lastCycleAt = now;
    state.journal = [...events, ...state.journal].slice(0, 120);
    state.ledger = state.ledger.slice(0, 60);
    state.decisions = state.decisions.slice(0, 80);

    const equity = equityUsd(state);
    const graded = state.decisions.filter((d) => d.gradedAt);
    return {
      state,
      report: {
        at: now, mode: observation.mode, regime, threshold,
        universe: evaluated,
        screened: evaluated.length,
        killed: evaluated.filter((p) => p.kills.length).length,
        borderline: borderline.map((p) => p.symbol),
        focus: focus ? focus.symbol : null,
        spend, entries, exits, grades, events,
        equityUsd: round(equity, 2),
        pnlUsd: round(equity - CONFIG.startingCashUsd, 2),
        pnlPct: round((equity / CONFIG.startingCashUsd - 1) * 100, 2),
        solBenchmarkPct: state.benchmark && regime.solPriceUsd
          ? round((regime.solPriceUsd / state.benchmark.startSolPriceUsd - 1) * 100, 2) : null,
        accuracy: graded.length
          ? { graded: graded.length, right: graded.filter((d) => d.correct).length,
              pct: round(graded.filter((d) => d.correct).length / graded.length * 100, 1) }
          : null,
      },
    };
  }

  return {
    CONFIG, normalizePools, readRegime, killSwitches, scorePool,
    informationGap, dataSpendDecision, freshState, equityUsd,
    positionSizeUsd, runCycle, fmtUsd, fmtPct, fmtInt, ageLabel, round,
  };
});
