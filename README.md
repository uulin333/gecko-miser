# 🦎 Gecko Miser

**An autonomous Solana market agent that manages its own data budget.**

Most AI agents treat API calls as free and burn them until a rate limit
stops them. Gecko Miser starts from the opposite premise: data has a
price, doubt can be priced, and an agent worth trusting should be able
to show its receipts.

It runs a small long-tail Solana book on **ten cents of data a day**:

- **Free data first.** One frugal look at the market — GeckoTerminal
  trending + new Solana pools, CoinGecko global regime, trending
  narratives and the SOL price — all keyless, cached, rate-guarded.
- **Hard refusals before scores.** Thin liquidity, newborn pools,
  24-hour volume twenty times a pool's entire depth, crowds too small
  to be a crowd, falling knives. Every refusal names the offending
  number.
- **Paid facts have to argue for themselves.** When a pool sits exactly
  on the decision line, the agent asks CoinGecko's x402 route for a live
  quote (a real HTTP 402, currently **$0.005 USDC** per Pro token
  record), computes the expected value of that one fact, and approves
  or refuses the spend in a public ledger.
- **Then it acts, explains, and confesses.** Mechanical paper positions
  capped at 0.3% of pool liquidity, stops and liquidity-collapse exits,
  a decision journal with the exact numbers used — and next cycle,
  every earlier call graded against real prices and against simply
  holding SOL. Wrong calls stay on the page.

> **Honest by construction.** The portfolio is paper. The x402 payment
> is **dry-run**: the 402 quote is real and re-confirmed live, but this
> demo holds no wallet and no keys, so no payment is ever executed.
> A borderline pool whose paid fact was approved but never delivered
> does *not* get the benefit of the doubt. Not financial advice.

Built for the Superteam Long Tail track **"AI Agents with CoinGecko
Data"** — *does it act reliably on its own, and are its answers grounded
in data?* It cycles on its own every three minutes, and every sentence
it writes contains the numbers it was computed from.

---

## Run it in under a minute

No build step, no backend, no account, no API key.

```bash
git clone <this-repo> && cd gecko-miser
python3 -m http.server 8000
# open http://localhost:8000
```

That is the whole deployment story — the same files work unchanged on
GitHub Pages or any static host. The agent wakes on load, runs a cycle
immediately, and keeps cycling. Use **Pause**, **Run cycle now**, or
**Replay** in the header.

Verify the engine without a browser or a network:

```bash
node test/engine.test.mjs
```

The tests run the identical `js/engine.js` the page loads, against
`data/snapshot.json` — real recorded API responses — and check the
kill-switches, the value-of-information decision (clear cases refused,
borderline approved, empty budget refused), depth caps, mechanical
exits, and grading across recorded frames.

## The loop

| Stage | What actually happens |
|---|---|
| **Observe** | 2 GeckoTerminal calls (Solana trending + new pools, with base/quote token and DEX included) and up to 3 CoinGecko calls (`/global`, `/search/trending`, SOL price), most of them cache hits. Hard guard: ≤4 requests per host per rolling minute, tracked across reloads. Data age is on screen; stale cache is labelled stale. |
| **Score** | One row per token, deepest pool kept. 0–100 from five auditable components: liquidity depth (25), breadth of demand — unique traders and buy share (20), momentum quality across 1h/6h/24h with a parabolic penalty (20), turnover health (15), structure — age, FDV/liquidity, CoinGecko mapping (20). Entry additionally requires net-positive momentum, because depth can make a falling token look respectable. |
| **Price the doubt** | See below. This is the product. |
| **Act** | Exits before entries, always. Stop −12%, take-profit +25%, liquidity collapse −40%, or score breaks the hold line. Entries sized by conviction, halved in a risk-off tape, never more than 0.3% of a pool's liquidity, max 5 positions, 20% cash reserve. |
| **Grade** | Every entry *and refusal* is marked against the next real observation and against SOL over the same window. Accuracy is shown with its sample size, because short horizons are noisy and the agent knows it. |

### The half-cent decision

Free data that already decides a question is worth $0 of paid data.
Near the entry threshold, uncertainty is real, so we price it:

```
EVI = position$ × uncertainty × informationGap
      × maxErrorReduction (6pp) × lossGivenError (8%)

uncertainty    = 4·p·(1−p),  p = sigmoid((score − threshold)/4)
informationGap = what the free record fails to settle, itemised:
                 no market cap, no CoinGecko coin id, windows that
                 disagree, a young pool, FDV far from depth,
                 a bot-heavy tape
hurdle         = quoted price × scarcity × 3
scarcity       = ~60 borderline calls compete for the day's
                 remaining budget, so a call spent now is also a
                 call not spent later
```

Approve only if `EVI ≥ hurdle`, the budget can pay, and the same pool
was not priced inside the last two hours. The assumptions (6 percentage
points of error reduction, 8% loss given a bad call) are stated in
`js/engine.js` precisely so they can be argued with. Ten cents a day
buys twenty facts against hundreds of possible cycles — scarcity is
the point, not an accident.

## How CoinGecko API is used

Data by **CoinGecko API**. Everything below was verified live, keyless,
on 2026-12-11.

| Endpoint | Host | Why this one |
|---|---|---|
| `GET /networks/solana/trending_pools?include=base_token,quote_token,dex` | GeckoTerminal v2 | The agent's eyes. One call carries `reserve_in_usd`, FDV, market cap, pool age, and volume / price change / buys / sells / unique traders across m5–h24 windows — the entire screen and score, with no per-pool follow-up calls. |
| `GET /networks/solana/new_pools?include=…` | GeckoTerminal v2 | The long tail being born. Almost all of it gets refused, in writing, which is itself useful signal about what "trending" filters out. Null-safe throughout: newborn pools have holes in their data. |
| `GET /global` | CoinGecko v3 | Regime. Total market cap and its 24h change raise the entry bar and halve size in a falling tape. Cached 10 minutes; regimes do not change every cycle. |
| `GET /search/trending` | CoinGecko v3 | Trending coins and categories in one call — the narrative weather the pools are trading in. Cached 10 minutes. |
| `GET /simple/price?ids=solana&…` | CoinGecko v3 | The benchmark. Every graded call is compared with simply holding SOL, and SOL's own 24h move feeds the risk-off rule. |
| `GET /x402/onchain/networks/solana/tokens/{address}` and `…/trending_pools` | CoinGecko Pro, x402 | The paid fact being priced. Unpaid, it answers **HTTP 402** with a `payment-required` header: $0.005 USDC, exact scheme, accepted on Base, Solana mainnet and Polygon. We stop there — dry-run, always. |
| `https://mcp.api.coingecko.com/mcp` | CoinGecko MCP (keyless) | Offered in the page as copy-paste config so a judge's own agent can audit Gecko Miser's homework through CoinGecko's official MCP server. |

Design choices that fall out of the API's real limits:

- **Keyless is per-IP (~5 calls/min/host), so the app is static.**
  Every visitor brings their own allowance instead of queueing behind
  one server key. No secret exists anywhere in this repo.
- **Bring your own key, optionally.** Paste a Demo or Pro/Analyst key
  and CoinGecko calls use your allowance (`x-cg-demo-api-key` /
  `x-cg-pro-api-key`). It lives only in your browser's localStorage and
  is sent only to CoinGecko. Without one, everything still works.
- **A CORS wrinkle, handled honestly.** The x402 402 response carries
  its terms in a `payment-required` header, but CoinGecko's CORS policy
  only exposes `link, per-page, total` — a browser can confirm the live
  402 yet cannot read the price from the header. So the app (1) tries to
  decode the header live every time, in case that changes, and
  (2) otherwise uses terms decoded by `tools/capture-snapshot.mjs`,
  labelled with when they were captured, while re-confirming the 402
  live. The UI always says which it is showing.

## Solana integration

The universe *is* Solana onchain data: DEX pools (PumpSwap, Raydium,
Meteora, Orca and friends, as reported by GeckoTerminal), base/quote
token mints, pool addresses linked straight to GeckoTerminal, liquidity
depth as the binding constraint on position size, and the x402 quote's
Solana-mainnet USDC payment option decoded alongside Base and Polygon.
The mandate excludes stablecoins and wrapped/bridged majors — this is a
long-tail Solana book, not a SOL tracker wearing a costume.

What it deliberately does **not** do: connect a wallet, sign anything,
or route a swap. A demo that asks judges to fund a wallet to see the
loop run is a demo most judges will not run. The dry-run boundary is
drawn in one place (`js/api.js` → `probeX402`), so wiring a real x402
client later is a small, reviewable change.

## Replay mode

`data/snapshot.json` holds real keyless responses recorded verbatim by

```bash
node tools/capture-snapshot.mjs   # appends one timestamped frame
```

— five spaced requests plus one unpaid x402 probe, nothing paid, no key.
**Replay** in the header feeds those frames through the identical
engine, frame by frame, so grading appears against later real prices
even with the network unplugged or the keyless pool returning 429.
If live data refuses the very first load, the page falls into replay on
its own and says so. Replay never touches the live paper book.

## Project layout

```
index.html                  the ledger
styles.css                  paper, ink, one gecko green
js/engine.js                pure decision engine — browser and Node, same file
js/api.js                   keyless data layer: cache, rate guard, BYOK, x402 probe
js/app.js                   cycles, persistence, rendering
data/snapshot.json          recorded real API responses for replay + tests
tools/capture-snapshot.mjs  record another frame (and decode the 402 terms)
test/engine.test.mjs        node test/engine.test.mjs — no framework, no network
```

## Limitations, stated plainly

- **Paper and dry-run.** No fills, no slippage model beyond the 0.3%
  depth cap, no fees, no MEV. Real long-tail execution is uglier.
- **The paid fact never arrives**, by design. Approved-but-undelivered
  borderline pools are watched, not bought — correct behaviour, but it
  means the demo cannot show a decision *changed* by Pro data, only
  priced.
- **Scores are heuristics, not alpha.** Five transparent components and
  hard rules, tuned for defensibility, not backtested for profit. The
  track record panel exists so nobody has to take that on faith.
- **Short grading horizons are noisy.** Three-minute marks say more
  about the tape than the agent; sample size is always on the label.
- **Keyless limits are real.** ~5 calls/min/host/IP, dynamic under load.
  The guard, caches and replay exist because 429s happen; a Demo key
  (BYOK) removes most of the friction.
- **x402 is experimental.** Price, routes and headers can change without
  notice; the probe is isolated in one function and the fallback price
  is labelled as such.
- **State is per-browser.** The book, journal and ledger live in
  localStorage. There is no server keeping score across visitors — yet.

## Where this goes next

1. A real x402 client behind the existing dry-run boundary, with a
   user-funded, hard-capped data wallet — and decisions visibly changed
   by the fact that arrived.
2. A shared, append-only public ledger so the agent's track record
   outlives one browser.
3. Narrative rotation as a second signal (CoinGecko categories are
   already in the observation), and LP-health triage for the pools the
   agent refuses.

## License

MIT. Data by [CoinGecko API](https://www.coingecko.com/en/api);
onchain pool data via [GeckoTerminal](https://www.geckoterminal.com).
Not financial advice.
