/**
 * Gecko Miser — data layer.
 *
 * Keyless by default, directly from the visitor's browser, because the
 * keyless CoinGecko / GeckoTerminal limits (~5 calls/min) are per IP:
 * a static page gives every judge their own allowance instead of making
 * everyone queue behind one server key.
 *
 * Discipline enforced here, not just promised in the README:
 *  - at most 4 requests per host per rolling minute, tracked in
 *    localStorage so a page reload does not reset the agent's manners;
 *  - TTL cache per endpoint, stale cache served (and labelled) on 429;
 *  - an optional bring-your-own CoinGecko key that never leaves this
 *    browser except in a header to CoinGecko itself;
 *  - the x402 probe stops at the real HTTP 402. Nothing is ever paid.
 */
(function () {
  'use strict';

  const LS = {
    cache: 'gecko-miser:cache:v1',
    rate: 'gecko-miser:rate:v1',
    key: 'gecko-miser:cg-key:v1',
  };
  const MAX_PER_HOST_PER_MINUTE = 4;

  const read = (k, fallback) => {
    try { return JSON.parse(localStorage.getItem(k)) ?? fallback; }
    catch { return fallback; }
  };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full/blocked: run uncached */ } };

  /* ------------------------------------------------------------ BYOK */

  function getKey() { return read(LS.key, null); }
  function setKey(key, plan) {
    if (!key) localStorage.removeItem(LS.key);
    else write(LS.key, { key: key.trim(), plan: plan === 'pro' ? 'pro' : 'demo' });
  }

  /** CoinGecko base + auth header, keyless unless the visitor brought a key. */
  function coingecko() {
    const k = getKey();
    if (k?.key && k.plan === 'pro') {
      return { base: 'https://pro-api.coingecko.com/api/v3',
               headers: { 'x-cg-pro-api-key': k.key }, mode: 'your Pro/Analyst key' };
    }
    if (k?.key) {
      return { base: 'https://api.coingecko.com/api/v3',
               headers: { 'x-cg-demo-api-key': k.key }, mode: 'your Demo key' };
    }
    return { base: 'https://api.coingecko.com/api/v3', headers: {}, mode: 'keyless' };
  }

  /* ---------------------------------------------- rate guard + cache */

  function requestsInLastMinute(host, now) {
    const rate = read(LS.rate, {});
    return (rate[host] || []).filter((t) => now - t < 60_000);
  }
  function noteRequest(host, now) {
    const rate = read(LS.rate, {});
    rate[host] = [...(rate[host] || []).filter((t) => now - t < 60_000), now];
    write(LS.rate, rate);
  }
  function rateStatus(now = Date.now()) {
    return ['api.geckoterminal.com', 'api.coingecko.com', 'pro-api.coingecko.com']
      .map((host) => ({ host, used: requestsInLastMinute(host, now).length,
                        max: MAX_PER_HOST_PER_MINUTE }))
      .filter((r) => r.used > 0 || r.host !== 'pro-api.coingecko.com');
  }

  /**
   * GET JSON with TTL cache. Returns { data, fetchedAt, fromCache, stale }.
   * Throws only when there is nothing honest to show.
   */
  async function getJson(url, { ttlMs = 150_000, headers = {}, force = false } = {}) {
    const now = Date.now();
    const cache = read(LS.cache, {});
    const hit = cache[url];
    if (hit && !force && now - hit.fetchedAt < ttlMs) {
      return { data: hit.data, fetchedAt: hit.fetchedAt, fromCache: true, stale: false };
    }
    const host = new URL(url).host;
    if (requestsInLastMinute(host, now).length >= MAX_PER_HOST_PER_MINUTE) {
      if (hit) return { data: hit.data, fetchedAt: hit.fetchedAt, fromCache: true, stale: true,
                        note: 'rate guard held the request' };
      throw new Error(`Rate guard: ${host} already used ${MAX_PER_HOST_PER_MINUTE} calls this minute.`);
    }
    noteRequest(host, now);
    let res;
    try {
      res = await fetch(url, { headers: { accept: 'application/json', ...headers } });
    } catch (err) {
      if (hit) return { data: hit.data, fetchedAt: hit.fetchedAt, fromCache: true, stale: true,
                        note: 'network error, serving cache' };
      throw err;
    }
    if (!res.ok) {
      if (hit) return { data: hit.data, fetchedAt: hit.fetchedAt, fromCache: true, stale: true,
                        note: `HTTP ${res.status}, serving cache` };
      throw new Error(`${host} answered HTTP ${res.status}${res.status === 429 ? ' (keyless rate limit)' : ''}.`);
    }
    const data = await res.json();
    cache[url] = { data, fetchedAt: now };
    // Keep the cache small enough for localStorage: newest 12 entries.
    const entries = Object.entries(cache).sort((a, b) => b[1].fetchedAt - a[1].fetchedAt).slice(0, 12);
    write(LS.cache, Object.fromEntries(entries));
    return { data, fetchedAt: now, fromCache: false, stale: false };
  }

  /* ---------------------------------------------------- one observation */

  const GT = 'https://api.geckoterminal.com/api/v2';

  /**
   * One frugal look at the market: 2 GeckoTerminal calls + up to 3
   * CoinGecko calls, most of them usually cache hits. Trending and
   * global context move slowly, so they are cached for 10 minutes;
   * pool data is the agent's eyes and refreshes every cycle.
   */
  async function observeLive({ force = false } = {}) {
    const cg = coingecko();
    const include = 'include=base_token,quote_token,dex&page=1';
    const jobs = {
      trendingPools: getJson(`${GT}/networks/solana/trending_pools?${include}`,
        { ttlMs: 120_000, force }),
      newPools: getJson(`${GT}/networks/solana/new_pools?${include}`,
        { ttlMs: 120_000, force }),
      solPrice: getJson(
        `${cg.base}/simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true`,
        { ttlMs: 120_000, headers: cg.headers, force }),
      trending: getJson(`${cg.base}/search/trending`,
        { ttlMs: 600_000, headers: cg.headers, force: false }),
      global: getJson(`${cg.base}/global`,
        { ttlMs: 600_000, headers: cg.headers, force: false }),
    };
    const settled = {};
    const problems = [];
    for (const [key, job] of Object.entries(jobs)) {
      try { settled[key] = await job; }
      catch (err) { problems.push(`${key}: ${err.message}`); }
    }
    if (!settled.trendingPools) {
      throw new Error('No live pool data — ' + (problems[0] || 'unknown error') +
        (problems.length > 1 ? ` (+${problems.length - 1} more calls refused)` : ''));
    }
    const fetched = Object.values(settled).map((r) => r.fetchedAt);
    return {
      mode: 'live',
      observedAt: Math.max(...fetched),
      trendingPools: settled.trendingPools.data,
      newPools: settled.newPools?.data ?? { data: [] },
      trending: settled.trending?.data ?? { coins: [], categories: [] },
      global: settled.global?.data ?? { data: {} },
      solPrice: settled.solPrice?.data ?? {},
      freshness: Object.fromEntries(Object.entries(settled).map(([k, r]) =>
        [k, { fetchedAt: r.fetchedAt, fromCache: r.fromCache, stale: r.stale, note: r.note || null }])),
      problems,
      keyMode: cg.mode,
    };
  }

  /* --------------------------------------------------------- x402 quote */

  const X402_URL =
    'https://pro-api.coingecko.com/api/v3/x402/onchain/networks/solana/trending_pools';
  let quoteCache = null;

  function decodePaymentRequired(header) {
    const parsed = JSON.parse(atob(header));
    return {
      x402Version: parsed.x402Version,
      resource: parsed.resource?.url ?? null,
      description: parsed.resource?.description ?? null,
      accepts: (parsed.accepts ?? []).map((a) => ({
        scheme: a.scheme, network: a.network, amount: a.amount,
        asset: a.asset, payTo: a.payTo, maxTimeoutSeconds: a.maxTimeoutSeconds,
      })),
    };
  }

  const priceOf = (quote) => {
    const amount = Number(quote?.accepts?.[0]?.amount);
    return Number.isFinite(amount) && amount > 0 ? amount / 1e6 : null; // USDC, 6 decimals
  };

  /**
   * Ask CoinGecko's x402 route what a fact costs, live, without paying.
   *
   * Honest wrinkle, verified 2026-12-11: the 402 response carries the
   * terms in a `payment-required` header, but CoinGecko's CORS policy
   * only exposes `link, per-page, total` — so a browser can confirm the
   * live 402 yet cannot read the price out of the header. We therefore
   * (1) try to read and decode the header every time, in case that
   * changes, and (2) otherwise use the terms decoded by
   * tools/capture-snapshot.mjs, labelled with when they were captured.
   * The UI always says which of the two it is showing.
   */
  async function probeX402(capturedQuote) {
    if (quoteCache && Date.now() - quoteCache.confirmedAt < 600_000) return quoteCache;
    let httpStatus = null, liveTerms = null, error = null;
    try {
      const res = await fetch(X402_URL, { headers: { accept: 'application/json' } });
      httpStatus = res.status;
      const header = res.headers.get('payment-required');
      if (header) liveTerms = decodePaymentRequired(header);
    } catch (err) { error = err.message; }

    const terms = liveTerms || capturedQuote?.quote || null;
    quoteCache = {
      url: X402_URL,
      httpStatus,
      confirmedAt: Date.now(),
      priceUsd: priceOf(terms) ?? 0.005,
      accepts: terms?.accepts ?? [],
      description: terms?.description ?? null,
      termsSource: liveTerms
        ? 'decoded live from the payment-required header'
        : capturedQuote
          ? `terms decoded ${capturedQuote.probedAt} by tools/capture-snapshot.mjs (CORS does not expose the payment-required header to browsers); HTTP ${httpStatus ?? '—'} re-confirmed live just now`
          : 'documented fallback price',
      error,
      dryRun: true,
    };
    return quoteCache;
  }

  /* ------------------------------------------------------------ replay */

  let snapshotPromise = null;
  function loadSnapshot() {
    snapshotPromise ??= fetch('data/snapshot.json').then((r) => {
      if (!r.ok) throw new Error('snapshot.json missing');
      return r.json();
    });
    return snapshotPromise;
  }

  function frameToObservation(frame, index, total) {
    return {
      mode: 'replay',
      observedAt: Date.parse(frame.capturedAt),
      trendingPools: frame.sources.trendingPools.data,
      newPools: frame.sources.newPools.data,
      trending: frame.sources.trending.data,
      global: frame.sources.global.data,
      solPrice: frame.sources.solPrice.data,
      freshness: {},
      problems: [],
      keyMode: 'recorded keyless responses',
      replay: { index, total, capturedAt: frame.capturedAt },
      x402Captured: frame.x402,
    };
  }

  window.GeckoData = {
    observeLive, probeX402, loadSnapshot, frameToObservation,
    getKey, setKey, rateStatus, priceOf, X402_URL,
  };
})();
