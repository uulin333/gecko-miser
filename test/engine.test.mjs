/**
 * Gecko Miser engine tests — no framework, no network.
 *
 *   node test/engine.test.mjs
 *
 * The fixture is data/snapshot.json: real keyless CoinGecko and
 * GeckoTerminal responses recorded by tools/capture-snapshot.mjs.
 * If the agent's story cannot survive its own recorded market, it
 * does not deserve a live one.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const E = createRequire(import.meta.url)('../js/engine.js');
const snapshot = JSON.parse(readFileSync(new URL('../data/snapshot.json', import.meta.url), 'utf8'));

let passed = 0;
const test = (name, fn) => { fn(); passed += 1; console.log(`  ok  ${name}`); };

const toObservation = (frame) => ({
  mode: 'replay',
  observedAt: Date.parse(frame.capturedAt),
  trendingPools: frame.sources.trendingPools.data,
  newPools: frame.sources.newPools.data,
  trending: frame.sources.trending.data,
  global: frame.sources.global.data,
  solPrice: frame.sources.solPrice.data,
});
const quoteOf = (frame) => ({
  priceUsd: Number(frame.x402.quote.accepts[0].amount) / 1e6,
  httpStatus: frame.x402.httpStatus,
  termsSource: 'recorded snapshot',
});

console.log('Gecko Miser engine, against the recorded market\n');

test('snapshot is real, timestamped, and carries a genuine 402 quote', () => {
  assert.ok(snapshot.frames.length >= 1);
  for (const f of snapshot.frames) {
    assert.ok(Date.parse(f.capturedAt) > 0);
    assert.equal(f.x402.httpStatus, 402);
    assert.equal(f.x402.quote.accepts[0].amount, '5000'); // $0.005 USDC, 6 decimals
    assert.ok(f.x402.quote.accepts.some((a) => a.network.startsWith('solana:')));
    assert.ok(f.sources.trendingPools.data.data.length > 5);
  }
});

const frame = snapshot.frames[0];
const now = Date.parse(frame.capturedAt);
const first = E.runCycle(E.freshState(now), toObservation(frame), quoteOf(frame));

test('one cycle screens a real universe and refuses most of it, in writing', () => {
  assert.ok(first.report.screened >= 20, `screened ${first.report.screened}`);
  assert.ok(first.report.killed > first.report.screened / 3);
  for (const p of first.report.universe.filter((x) => x.kills.length)) {
    assert.ok(p.kills[0].length > 25, 'every refusal names its number');
  }
});

test('scores are bounded and decompose into five components', () => {
  for (const p of first.report.universe) {
    assert.ok(p.score >= 0 && p.score <= 100);
    assert.deepEqual(Object.keys(p.parts).sort(),
      ['breadth', 'depth', 'momentum', 'structure', 'turnover']);
  }
});

test('kill-switches catch churn, newborns and thin pools', () => {
  const base = {
    symbol: 'TEST', priceUsd: 1, liquidityUsd: 500_000, ageHours: 500,
    turnover24h: 1.2, fdvToLiquidity: 8, volume: { h24: 600_000 },
    change: { h24: 5 }, trades24h: { uniqueTraders: 900 },
  };
  assert.equal(E.killSwitches(base).length, 0);
  assert.ok(E.killSwitches({ ...base, turnover24h: 48 }).some((k) => k.includes('48.0x')));
  assert.ok(E.killSwitches({ ...base, ageHours: 0.05 }).some((k) => k.includes('too young')));
  assert.ok(E.killSwitches({ ...base, liquidityUsd: 900 }).some((k) => k.includes('floor')));
  assert.ok(E.killSwitches({ ...base, symbol: 'USDC' }).some((k) => k.includes('mandate')));
});

test('the data-spend decision changes with the data — it is not theatre', () => {
  const budget = { totalUsd: 0.10, approvedUsd: 0, approvals: 0, refusals: 0 };
  const quote = { priceUsd: 0.005, httpStatus: 402 };
  const mk = (score, extra = {}) => ({
    symbol: 'X', tokenAddress: 'x'.repeat(40), score, kills: [],
    marketCapUsd: null, coingeckoCoinId: null, ageHours: 30, fdvToLiquidity: 25,
    change: { h1: 4, h6: -6, h24: 10 },
    trades24h: { buys: 2000, sells: 1800, uniqueTraders: 300 },
    liquidityUsd: 300_000, ...extra,
  });
  const clear = E.dataSpendDecision({ candidate: mk(88), threshold: 68, quote, budget, positionUsd: 500 });
  const hopeless = E.dataSpendDecision({ candidate: mk(41), threshold: 68, quote, budget, positionUsd: 500 });
  const borderline = E.dataSpendDecision({ candidate: mk(68.5), threshold: 68, quote, budget, positionUsd: 500 });
  const broke = E.dataSpendDecision({ candidate: mk(68.5), threshold: 68, quote,
    budget: { ...budget, approvedUsd: 0.10 }, positionUsd: 500 });
  assert.equal(clear.action, 'skip', 'certainty is not information');
  assert.equal(hopeless.action, 'skip');
  assert.equal(borderline.action, 'approve-dry-run');
  assert.ok(borderline.eviUsd > borderline.hurdleUsd);
  assert.equal(broke.action, 'skip', 'an empty budget lowers confidence, it does not borrow');
  assert.match(borderline.reason, /Dry-run/);
});

test('paper book respects depth caps, reserves and position limits', () => {
  const { state, report } = first;
  assert.ok(state.positions.length <= E.CONFIG.maxPositions);
  for (const p of state.positions) {
    assert.ok(p.costUsd <= p.entryLiquidityUsd * E.CONFIG.maxPositionPctLiquidity + 0.01,
      `${p.symbol} sized beyond 0.3% of its pool`);
    assert.ok(p.costUsd >= E.CONFIG.minPositionUsd);
  }
  assert.ok(Math.abs(report.equityUsd - E.CONFIG.startingCashUsd) < 1,
    'a fresh book neither creates nor destroys paper money');
  assert.ok(state.budget.approvedUsd <= state.budget.totalUsd);
});

test('a borderline pool whose paid fact never arrived is not bought on faith', () => {
  const s = first.report.spend;
  if (s?.action === 'approve-dry-run' && s.score < s.threshold + 3) {
    assert.ok(!first.state.positions.some((p) => p.tokenAddress === s.tokenAddress));
  }
});

if (snapshot.frames.length > 1) {
  test('later real prices grade earlier decisions, refusals included', () => {
    let state = E.freshState(Date.parse(snapshot.frames[0].capturedAt));
    let report;
    for (const f of snapshot.frames) {
      ({ state, report } = E.runCycle(state, toObservation(f), quoteOf(f)));
    }
    const graded = state.decisions.filter((d) => d.gradedAt);
    assert.ok(graded.length > 0, 'expected at least one graded call across frames');
    for (const g of graded) {
      assert.equal(typeof g.movePct, 'number');
      assert.equal(typeof g.correct, 'boolean');
    }
    console.log(`       ${graded.length} calls graded, ${graded.filter((g) => g.correct).length} right; ` +
      `paper equity ${E.fmtUsd(report.equityUsd)}, SOL ${E.fmtPct(report.solBenchmarkPct, 2)} over the same window`);
  });
} else {
  console.log('  ..  single-frame snapshot: run tools/capture-snapshot.mjs again later to test grading');
}

test('exits are mechanical: stop-loss fires without a meeting', () => {
  const state = E.freshState(now);
  const pool = first.report.universe.find((p) => !p.kills.length);
  state.cashUsd = 9500;
  state.positions.push({
    poolAddress: pool.poolAddress, tokenAddress: pool.tokenAddress, symbol: pool.symbol,
    name: pool.name, dex: pool.dex, entryAt: now - 3_600_000,
    entryPriceUsd: pool.priceUsd * 1.5, lastPriceUsd: pool.priceUsd * 1.5,
    lastSeenAt: now - 3_600_000, qty: 500 / (pool.priceUsd * 1.5), costUsd: 500,
    entryScore: 75, entryLiquidityUsd: pool.liquidityUsd,
  });
  const { state: after, report } = E.runCycle(state, toObservation(frame), quoteOf(frame));
  assert.equal(report.exits.length, 1);
  assert.match(report.exits[0].exitReason, /stop-loss/);
  assert.ok(after.cashUsd > 9500);
});

console.log(`\n${passed} tests passed. First recorded cycle: ` +
  `${first.report.screened} pools screened, ${first.report.killed} refused, ` +
  `${first.report.entries.length} paper entr${first.report.entries.length === 1 ? 'y' : 'ies'}, ` +
  `data decision = ${first.report.spend?.action} on ${first.report.spend?.symbol}.`);
