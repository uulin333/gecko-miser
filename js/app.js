/**
 * Gecko Miser — the page around the engine.
 *
 * Live mode: the agent wakes on load, runs a cycle, then keeps cycling
 * every three minutes inside the keyless rate limits. Its paper book,
 * journal and data ledger persist in this browser.
 *
 * Replay mode: the same engine, fed recorded real API responses from
 * data/snapshot.json, frame by frame — so a judge who hits a 429 still
 * watches the full loop, grading included. Replay never touches the
 * live book.
 */
(function () {
  'use strict';

  const E = window.GeckoMiser;
  const D = window.GeckoData;
  const { fmtUsd, fmtPct, fmtInt, ageLabel } = E;
  const STATE_KEY = 'gecko-miser:state:v1';
  const CYCLE_MS = 3 * 60_000;

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const stamp = (ms) => new Date(ms).toLocaleString([], {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const signClass = (v) => (v == null ? '' : v >= 0 ? 'pos' : 'neg');

  let mode = 'live';
  let state = null;
  let report = null;
  let quote = null;
  let observation = null;
  let snapshot = null;
  let replayIndex = 0;
  let paused = false;
  let busy = false;
  let nextCycleAt = null;
  let replayTimer = null;

  /* ------------------------------------------------------------ state */

  function loadLiveState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STATE_KEY));
      if (saved && saved.version === 1) return saved;
    } catch { /* start clean */ }
    return E.freshState(Date.now());
  }
  function saveLiveState() {
    if (mode === 'live') {
      try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch { /* private mode */ }
    }
  }

  function notice(text) {
    const el = $('notice');
    el.hidden = !text;
    el.innerHTML = text || '';
  }

  /* ------------------------------------------------------------ cycles */

  async function ensureSnapshot() {
    if (!snapshot) {
      try { snapshot = await D.loadSnapshot(); } catch { snapshot = { frames: [] }; }
    }
    return snapshot;
  }

  async function runLiveCycle({ force = false } = {}) {
    if (busy) return;
    busy = true; syncControls('reading the market…');
    try {
      await ensureSnapshot();
      const captured = snapshot.frames[snapshot.frames.length - 1]?.x402 ?? null;
      observation = await D.observeLive({ force });
      quote = await D.probeX402(captured);
      ({ state, report } = E.runCycle(state, observation, quote));
      saveLiveState();
      nextCycleAt = Date.now() + CYCLE_MS;
      const stale = Object.entries(observation.freshness)
        .filter(([, f]) => f.stale).map(([k, f]) => `${k} (${f.note || 'cached'})`);
      notice(observation.problems.length || stale.length
        ? `<strong>Data note:</strong> ${esc([...observation.problems, ...stale].join(' · '))}. ` +
          'Cached numbers are labelled, never dressed up as live.'
        : '');
      render();
    } catch (err) {
      if (!report) {
        // First load and the keyless pool said no: show the recorded
        // loop instead of an empty page, and say exactly that.
        await enterReplay(
          `<strong>Live data refused us:</strong> ${esc(err.message)} ` +
          'You are watching the recorded replay instead — real API responses, ' +
          'real timestamps. Press <em>Go live</em> to try the keyless pool again.');
      } else {
        notice(`<strong>Cycle skipped:</strong> ${esc(err.message)} The book below is the last honest state; the agent will retry on schedule.`);
        nextCycleAt = Date.now() + 60_000;
      }
    } finally {
      busy = false; syncControls();
    }
  }

  async function enterReplay(message) {
    await ensureSnapshot();
    if (!snapshot.frames.length) { notice('No snapshot available for replay.'); return; }
    mode = 'replay';
    replayIndex = 0;
    state = E.freshState(Date.parse(snapshot.frames[0].capturedAt));
    notice(message ||
      `<strong>Replay:</strong> ${snapshot.frames.length} recorded observation` +
      `${snapshot.frames.length > 1 ? 's' : ''} of real keyless CoinGecko + GeckoTerminal ` +
      'responses, run through the identical engine. The live paper book is untouched.');
    runReplayFrame();
    // Let the first frame breathe, then walk forward so grading appears
    // on its own — that is the point of the demo.
    clearTimeout(replayTimer);
    if (snapshot.frames.length > 1 && !paused) {
      replayTimer = setTimeout(function step() {
        if (mode !== 'replay' || paused) return;
        if (replayIndex < snapshot.frames.length - 1) {
          replayIndex += 1; runReplayFrame();
          replayTimer = setTimeout(step, 9000);
        }
      }, 9000);
    }
  }

  function runReplayFrame() {
    const frame = snapshot.frames[replayIndex];
    observation = D.frameToObservation(frame, replayIndex, snapshot.frames.length);
    const terms = frame.x402?.quote ?? null;
    quote = {
      url: frame.x402?.url, httpStatus: frame.x402?.httpStatus ?? null,
      confirmedAt: Date.parse(frame.x402?.probedAt || frame.capturedAt),
      priceUsd: D.priceOf(terms) ?? 0.005,
      accepts: terms?.accepts ?? [], description: terms?.description ?? null,
      termsSource: `decoded from the payment-required header recorded ${frame.x402?.probedAt || frame.capturedAt}`,
      dryRun: true,
    };
    ({ state, report } = E.runCycle(state, observation, quote));
    render();
    syncControls();
  }

  async function goLive() {
    clearTimeout(replayTimer);
    mode = 'live';
    state = loadLiveState();
    report = null;
    notice('');
    await runLiveCycle();
  }

  /* ----------------------------------------------------------- render */

  function render() {
    if (!report) return;
    renderStats(); renderRegime(); renderDecision(); renderBudget();
    renderBook(); renderGrades(); renderJournal(); renderUniverse();
    syncControls();
  }

  function renderStats() {
    const b = state.budget;
    const left = b.totalUsd - b.approvedUsd;
    const acc = report.accuracy;
    const cells = [
      ['Paper equity', fmtUsd(report.equityUsd),
        `${state.positions.length} open · ${fmtUsd(state.cashUsd)} cash`, ''],
      ['Paper P&L', `${report.pnlUsd >= 0 ? '+' : ''}${fmtUsd(report.pnlUsd)}`,
        `${fmtPct(report.pnlPct, 2)} on $10,000 pretend`, signClass(report.pnlUsd)],
      ['SOL, same period', report.solBenchmarkPct == null ? '—' : fmtPct(report.solBenchmarkPct, 2),
        'the do-nothing benchmark', signClass(report.solBenchmarkPct)],
      ['Data budget left', fmtUsd(left, 3),
        `${b.approvals} approved · ${b.refusals} refused today`, ''],
      ['Calls graded right', acc ? `${acc.right}/${acc.graded}` : '—',
        acc ? `${acc.pct}% — wrong ones stay on the page` : 'first grades land next cycle', ''],
    ];
    $('stat-strip').innerHTML = cells.map(([label, value, note, cls]) => `
      <div class="stat">
        <div class="stat-label">${esc(label)}</div>
        <div class="stat-value ${cls}">${esc(value)}</div>
        <div class="stat-note">${esc(note)}</div>
      </div>`).join('');
  }

  function renderRegime() {
    const r = report.regime;
    const ageS = Math.max(0, Math.round((Date.now() - report.at) / 1000));
    const when = mode === 'replay'
      ? `recorded ${stamp(report.at)} · frame ${observation.replay.index + 1}/${observation.replay.total}`
      : `data as of ${time(report.at)} (${ageS < 90 ? ageS + 's' : Math.round(ageS / 60) + 'm'} old) · ${esc(observation.keyMode)}`;
    $('regime').innerHTML = `
      <span class="stance stance-${esc(r.stance)}">${esc(r.stance)} tape</span>
      <span>SOL <b>${fmtUsd(r.solPriceUsd)}</b> <span class="${signClass(r.solChange24hPct)}">${fmtPct(r.solChange24hPct)}</span> 24h</span>
      <span>crypto mcap <b>${fmtUsd(r.totalMarketCapUsd)}</b> <span class="${signClass(r.globalChange24hPct)}">${fmtPct(r.globalChange24hPct)}</span></span>
      <span>entry bar <b>${report.threshold}</b>${r.stance === 'risk-off' ? ' (raised, size halved)' : ''}</span>
      <span>trending <b>${esc(r.trendingCoins.join(' · ') || '—')}</b></span>
      ${r.trendingCategories[0] ? `<span>hottest narrative <b>${esc(r.trendingCategories[0].name)}</b> ${fmtPct(r.trendingCategories[0].change1hPct)} 1h</span>` : ''}
      <span>${when}</span>`;
  }

  const NETWORK_NAMES = {
    'eip155:8453': 'Base', 'eip155:137': 'Polygon',
  };
  const networkName = (n) => NETWORK_NAMES[n] || (String(n).startsWith('solana:') ? 'Solana mainnet' : n);

  function renderDecision() {
    const s = report.spend;
    if (!s) { $('decision').innerHTML = '<p class="empty">No candidate was close enough to price.</p>'; return; }
    const approved = s.action === 'approve-dry-run';
    const math = [
      ['x402 quote', fmtUsd(s.quotedPriceUsd, 3),
        `HTTP ${quote?.httpStatus ?? '—'} · one Pro token record`],
      ['Expected value', s.eviUsd ? fmtUsd(s.eviUsd, 3) : '$0',
        s.uncertainty != null
          ? `uncertainty ${s.uncertainty.toFixed(2)} × info gap ${s.informationGap.toFixed(2)} × ${fmtUsd(s.positionUsd)} at risk`
          : 'the free data already decides it'],
      ['Hurdle', s.hurdleUsd ? fmtUsd(s.hurdleUsd, 3) : fmtUsd(s.shadowCostUsd * 3, 3),
        `quote × scarcity (${fmtUsd(s.shadowCostUsd, 3)} shadow) × 3 margin`],
      ['Budget after', fmtUsd(state.budget.totalUsd - state.budget.approvedUsd, 3),
        `of ${fmtUsd(state.budget.totalUsd, 2)} for ${esc(state.budget.day)}`],
    ];
    $('decision').innerHTML = `
      <div class="decision-verdict">
        <div class="stamp ${approved ? 'stamp-approve' : 'stamp-refuse'}">
          ${approved ? 'Approved<br>dry-run' : 'Kept the<br>money'}
        </div>
        <div>
          <h3>${approved
            ? `${esc(s.symbol)} was worth a paid fact. We still did not pay.`
            : `${esc(s.symbol)} did not earn a half-cent.`}</h3>
          <p>${esc(s.reason)}</p>
        </div>
      </div>
      <div class="math">${math.map(([k, v, n]) => `
        <div><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div><div class="n">${esc(n)}</div></div>`).join('')}
      </div>
      <div class="quote-box">
        <b>Live quote, unpaid:</b> GET ${esc(s.endpoint)}<br>
        Answer: <b>HTTP ${esc(quote?.httpStatus ?? '—')} Payment Required</b> ·
        ${fmtUsd(s.quotedPriceUsd, 3)} USDC, exact scheme, accepted on
        ${esc((quote?.accepts || []).map((a) => networkName(a.network)).join(' · ') || '—')}.<br>
        Terms: ${esc(quote?.termsSource || '—')}.<br>
        <span class="dry">Dry-run:</span> the quote is real, the payment is not executed —
        this demo holds no wallet and no keys, so approved facts are recorded as
        budget reserved and the agent acts only on free data.
      </div>`;
  }

  function renderBudget() {
    const b = state.budget;
    const pct = Math.min(100, b.approvedUsd / b.totalUsd * 100);
    const rates = mode === 'live'
      ? D.rateStatus().map((r) => `${r.host.replace('api.', '')} ${r.used}/${r.max} this minute`).join(' · ')
      : 'replay makes no network calls';
    $('budget').innerHTML = `
      <div class="budget-meter" role="img"
           aria-label="${fmtUsd(b.approvedUsd, 3)} of ${fmtUsd(b.totalUsd, 2)} data budget approved">
        <div class="spent" style="width:${pct}%"></div><div class="left"></div>
      </div>
      <div class="budget-line">
        <span><b>${fmtUsd(b.approvedUsd, 3)}</b> approved (dry-run)</span>
        <span><b>${fmtUsd(b.totalUsd - b.approvedUsd, 3)}</b> left</span>
      </div>
      <p class="fineprint">
        Ten cents buys twenty x402 facts against hundreds of possible cycles,
        which is exactly why each one has to argue for itself.
        Free calls are rationed too: ${esc(rates)}.
      </p>`;
    $('ledger').innerHTML = state.ledger.slice(0, 8).map((l) => `
      <li>
        <div class="l-top">
          <span>${esc(time(l.at))} · ${esc(l.symbol)} · ${l.score}/${l.threshold}</span>
          <span class="${l.action === 'approve-dry-run' ? 'amt-approve' : 'amt-refuse'}">
            ${l.action === 'approve-dry-run' ? '−' + fmtUsd(l.quotedPriceUsd, 3) : 'kept ' + fmtUsd(l.quotedPriceUsd, 3)}
          </span>
        </div>
        <div class="l-why">${esc(l.reason)}</div>
      </li>`).join('') || '<li class="empty">No entries yet.</li>';
  }

  function renderBook() {
    const positions = state.positions.map((p) => {
      const value = p.qty * p.lastPriceUsd;
      const pnlPct = (p.lastPriceUsd / p.entryPriceUsd - 1) * 100;
      const stale = p.lastSeenAt < report.at;
      return `<div class="position">
        <div class="p-top">
          <span class="sym">${esc(p.symbol)}</span>
          <span class="pnl ${signClass(pnlPct)}">${fmtPct(pnlPct, 2)}</span>
        </div>
        <div class="p-rows">
          ${fmtUsd(p.costUsd)} in at ${fmtUsd(p.entryPriceUsd)} · now ${fmtUsd(p.lastPriceUsd)} (${fmtUsd(value)})<br>
          score ${p.entryScore} → ${p.lastScore ?? '—'} · ${esc(p.dex)} · since ${esc(stamp(p.entryAt))}
          ${stale ? `<br>not in the latest universe — last seen ${esc(stamp(p.lastSeenAt))}, price held, not invented` : ''}
        </div>
      </div>`;
    }).join('');
    const closed = state.closed.slice(0, 4).map((c) => `
      <div class="closed-line"><b>${esc(c.symbol)}</b>
        <span class="${signClass(c.pnlPct)}">${fmtPct(c.pnlPct, 2)}</span> — ${esc(c.exitReason)}</div>`).join('');
    $('book').innerHTML = `
      ${positions || '<p class="empty">All cash. The agent is waiting for a pool that can defend itself with free data.</p>'}
      <div class="book-totals">
        cash <b>${fmtUsd(state.cashUsd)}</b> · equity <b>${fmtUsd(report.equityUsd)}</b><br>
        stop ${E.CONFIG.stopLossPct}% · take-profit +${E.CONFIG.takeProfitPct}% ·
        max ${E.CONFIG.maxPositions} positions · ≤0.3% of any pool
      </div>
      ${closed ? `<h3 class="mini-h">Recently closed</h3>${closed}` : ''}`;
  }

  function renderGrades() {
    const graded = state.decisions.filter((d) => d.gradedAt);
    const acc = report.accuracy;
    $('grades').innerHTML = acc ? `
      <div class="accuracy">${acc.pct}%</div>
      <p class="fineprint" style="margin-top:.3rem">
        ${acc.right} of ${acc.graded} graded calls right, entries and refusals alike.
        Short horizons are noisy and the agent knows it — the sample size is on the label.
      </p>
      ${graded.slice(0, 8).map((g) => `
        <div class="grade-line">
          <span class="tick ${g.correct ? 'tick-right' : 'tick-wrong'}">${g.correct ? '✓' : '✗'}</span>
          <span><b>${esc(g.symbol)}</b> ${g.action === 'enter' ? 'entered' : 'refused'} ·
          ${fmtPct(g.movePct, 2)} in ${g.horizonMinutes}m (SOL ${fmtPct(g.solMovePct, 2)})</span>
        </div>`).join('')}`
      : `<p class="empty">Nothing graded yet. Decisions from this cycle are marked
         against real prices on the next one — including the refusals, which is
         where agents usually hide.</p>`;
  }

  function renderJournal() {
    $('journal').innerHTML = state.journal.slice(0, 14).map((e) => `
      <li>
        <div class="j-when">${esc(time(e.at))}<br>cycle ${e.cycle}</div>
        <div>
          <span class="j-kind kind-${esc(e.kind)}">${esc(e.kind)}</span>
          <h3>${esc(e.title)}</h3>
          <p>${esc(e.body)}</p>
        </div>
      </li>`).join('') || '<li class="empty">The journal is blank until the first cycle.</li>';
  }

  function renderUniverse() {
    const rows = report.universe
      .filter((p) => !p.kills.length || p.source === 'trending')
      .slice(0, 20);
    const verdictClass = {
      'entry grade': 'v-entry', borderline: 'v-borderline',
      refused: 'v-refused', 'too weak': 'v-weak', 'no momentum': 'v-weak',
    };
    const held = new Set(state.positions.map((p) => p.tokenAddress));
    $('universe').querySelector('tbody').innerHTML = rows.map((p) => {
      const segs = ['depth', 'breadth', 'momentum', 'turnover', 'structure']
        .map((k) => `<i class="seg-${k}" style="width:${p.parts[k]}%" title="${k} ${p.parts[k]}"></i>`).join('');
      const why = p.kills[0]
        || (!p.momentumGate ? `momentum ${p.parts.momentum}/20 — depth cannot buy a falling tape`
        : p.verdict === 'borderline' ? `${Math.abs(p.score - report.threshold).toFixed(1)} points from the line — this is where paid facts get priced`
        : '');
      // data-label repeats the column header on each cell: on narrow
      // screens CSS re-lays this same row out as a card, so nothing —
      // verdict and refusal reason included — hides behind a sideways
      // scroll. Desktop keeps the full table.
      return `<tr>
        <td class="cell-pool" data-label="Pool">
          <a class="sym" href="https://www.geckoterminal.com/solana/pools/${encodeURIComponent(p.poolAddress)}" rel="noopener">${esc(p.symbol)}</a>
          ${held.has(p.tokenAddress) ? ' <span class="verdict v-entry">held</span>' : ''}
          <span class="sub">${esc(p.name)} · ${esc(p.dex)} · ${esc(ageLabel(p.ageHours))}</span>
        </td>
        <td class="score-cell" data-label="Score"><span class="score-num">${p.score}</span>
          <div class="score-bar" aria-hidden="true">${segs}</div>
          <span class="sub">depth · breadth · momentum · turnover · structure</span></td>
        <td class="mono" data-label="Liquidity">${fmtUsd(p.liquidityUsd)}</td>
        <td class="mono" data-label="24h vol / depth">${fmtUsd(p.volume.h24)}<span class="sub">${p.turnover24h == null ? '—' : p.turnover24h.toFixed(2) + 'x depth'}</span></td>
        <td class="mono" data-label="Traders">${fmtInt(p.trades24h.uniqueTraders)}<span class="sub">${fmtInt(p.trades24h.buys)} buys / ${fmtInt(p.trades24h.sells)} sells</span></td>
        <td class="mono" data-label="1h · 6h · 24h">
          <span class="${signClass(p.change.h1)}">${fmtPct(p.change.h1)}</span> ·
          <span class="${signClass(p.change.h6)}">${fmtPct(p.change.h6)}</span> ·
          <span class="${signClass(p.change.h24)}">${fmtPct(p.change.h24)}</span>
        </td>
        <td class="cell-verdict" data-label="Verdict"><span class="verdict ${verdictClass[p.verdict] || 'v-weak'}">${esc(p.verdict)}</span>
          ${why ? `<span class="why">${esc(why)}</span>` : ''}</td>
      </tr>`;
    }).join('');
    $('universe-note').textContent =
      `${report.screened} Solana pools screened this cycle (${report.killed} refused by hard rules, ` +
      `most of them minutes-old new pools). One row per token, deepest pool kept. ` +
      `Scores are five auditable components — hover a bar segment for its points, ` +
      `or read js/engine.js, which is the same file the tests run.`;
  }

  /* ---------------------------------------------------------- controls */

  function syncControls(statusText) {
    const pill = $('mode-pill');
    pill.textContent = mode === 'live' ? '● LIVE' : '◐ REPLAY';
    pill.className = 'pill ' + (mode === 'live' ? 'pill-live' : 'pill-replay');
    $('btn-mode').textContent = mode === 'live' ? 'Replay' : 'Go live';
    $('btn-pause').textContent = paused ? 'Resume' : 'Pause';
    $('btn-pause').setAttribute('aria-pressed', String(paused));
    $('btn-run').disabled = busy;
    $('btn-run').textContent = mode === 'replay'
      ? (replayIndex < (snapshot?.frames.length ?? 1) - 1 ? 'Next recorded frame' : 'Replay from start')
      : 'Run cycle now';
    if (statusText) { $('cycle-status').textContent = statusText; return; }
    if (mode === 'replay') {
      $('cycle-status').textContent = report
        ? `frame ${replayIndex + 1}/${snapshot.frames.length} · ${stamp(report.at)}` : 'replay';
    } else if (paused) {
      $('cycle-status').textContent = 'paused — the miser rests';
    } else if (nextCycleAt) {
      const s = Math.max(0, Math.round((nextCycleAt - Date.now()) / 1000));
      $('cycle-status').textContent =
        `cycle ${state?.cycles ?? 0} · next in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    }
  }

  $('btn-run').addEventListener('click', async () => {
    if (mode === 'live') { await runLiveCycle({ force: true }); return; }
    clearTimeout(replayTimer);
    if (replayIndex < snapshot.frames.length - 1) { replayIndex += 1; runReplayFrame(); }
    else await enterReplay();
  });
  $('btn-pause').addEventListener('click', () => {
    paused = !paused;
    if (paused) clearTimeout(replayTimer);
    syncControls();
  });
  $('btn-mode').addEventListener('click', async () => {
    if (mode === 'live') await enterReplay(); else await goLive();
  });
  $('btn-reset').addEventListener('click', async () => {
    if (!confirm('Reset the paper book, journal and data ledger in this browser?')) return;
    localStorage.removeItem(STATE_KEY);
    if (mode === 'replay') await enterReplay();
    else { state = E.freshState(Date.now()); report = null; await runLiveCycle({ force: true }); }
  });
  $('btn-copy-mcp').addEventListener('click', async (e) => {
    try {
      // textContent, not innerText: the block wraps on narrow screens,
      // and the copied config must stay byte-for-byte the authored JSON.
      await navigator.clipboard.writeText($('mcp-config').textContent);
      e.target.textContent = 'Copied';
      setTimeout(() => { e.target.textContent = 'Copy config'; }, 1600);
    } catch { e.target.textContent = 'Select it manually'; }
  });

  const dialog = $('key-dialog');
  $('btn-key').addEventListener('click', () => {
    const k = D.getKey();
    $('key-plan').value = k?.plan || 'demo';
    $('key-input').value = '';
    $('key-input').placeholder = k?.key ? 'a key is saved — paste to replace it' : 'CG-…';
    dialog.showModal();
  });
  $('key-form').addEventListener('submit', () => {
    const value = $('key-input').value.trim();
    if (value) D.setKey(value, $('key-plan').value);
    if (mode === 'live') runLiveCycle({ force: true });
  });
  $('btn-key-clear').addEventListener('click', () => {
    D.setKey(null); dialog.close();
    if (mode === 'live') runLiveCycle({ force: true });
  });

  // The autonomous part: a quiet three-minute heartbeat, well inside
  // the keyless limits, that never fires while a cycle is running.
  setInterval(() => {
    if (mode !== 'live' || paused || busy) { if (!busy) syncControls(); return; }
    if (nextCycleAt && Date.now() >= nextCycleAt) runLiveCycle();
    else syncControls();
  }, 1000);

  state = loadLiveState();
  runLiveCycle();
})();
