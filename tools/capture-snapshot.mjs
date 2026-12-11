#!/usr/bin/env node
/**
 * Capture one real observation frame for Gecko Miser's replay mode.
 *
 * Uses only keyless CoinGecko / GeckoTerminal endpoints plus one unpaid
 * x402 probe (it stops at the HTTP 402 quote — nothing is ever paid).
 * Requests are deliberately few and spaced out to respect the keyless
 * rate limits (~5 calls/min/host). Run it again later to append another
 * frame; replay then grades the agent's earlier decisions against the
 * later, real prices.
 *
 *   node tools/capture-snapshot.mjs
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = fileURLToPath(new URL('../data/snapshot.json', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, label) {
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${label}: HTTP ${res.status} from ${url}`);
  return res.json();
}

/** Decode the x402 v2 `payment-required` header (base64 JSON). */
export function decodePaymentRequired(header) {
  const parsed = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  return {
    x402Version: parsed.x402Version,
    resource: parsed.resource?.url ?? null,
    description: parsed.resource?.description ?? null,
    accepts: (parsed.accepts ?? []).map((a) => ({
      scheme: a.scheme,
      network: a.network,
      amount: a.amount,
      asset: a.asset,
      payTo: a.payTo,
      maxTimeoutSeconds: a.maxTimeoutSeconds,
    })),
  };
}

async function probeX402() {
  // Onchain Solana trending pools is one of the five x402-supported routes.
  const url =
    'https://pro-api.coingecko.com/api/v3/x402/onchain/networks/solana/trending_pools';
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  const header = res.headers.get('payment-required');
  if (res.status !== 402 || !header) {
    return { url, httpStatus: res.status, quote: null, probedAt: new Date().toISOString() };
  }
  return {
    url,
    httpStatus: 402,
    quote: decodePaymentRequired(header),
    probedAt: new Date().toISOString(),
    note: 'Unpaid probe. The 402 quote is real; no payment was made.',
  };
}

async function main() {
  const frame = { capturedAt: new Date().toISOString(), sources: {} };

  const jobs = [
    ['trendingPools',
      'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?include=base_token,quote_token,dex&page=1'],
    ['newPools',
      'https://api.geckoterminal.com/api/v2/networks/solana/new_pools?include=base_token,quote_token,dex&page=1'],
    ['trending', 'https://api.coingecko.com/api/v3/search/trending'],
    ['global', 'https://api.coingecko.com/api/v3/global'],
    ['solPrice',
      'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true'],
  ];

  for (const [key, url] of jobs) {
    frame.sources[key] = { url, data: await getJson(url, key) };
    console.log(`captured ${key}`);
    await sleep(1500); // stay well inside keyless limits
  }

  frame.x402 = await probeX402();
  console.log(`x402 probe: HTTP ${frame.x402.httpStatus}`,
    frame.x402.quote ? `amount=${frame.x402.quote.accepts[0]?.amount}` : '(no quote)');

  let snapshot = {
    description:
      'Real keyless CoinGecko + GeckoTerminal responses, captured verbatim for offline replay. ' +
      'Each frame is one observation round; timestamps are the true capture times. Data by CoinGecko API.',
    frames: [],
  };
  try {
    snapshot = JSON.parse(await readFile(OUT, 'utf8'));
  } catch { /* first capture */ }
  snapshot.frames.push(frame);

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(snapshot, null, 1));
  console.log(`wrote ${OUT} (${snapshot.frames.length} frame(s), latest ${frame.capturedAt})`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
